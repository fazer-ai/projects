import {
  Bug,
  CircleCheck,
  CircleX,
  Clock,
  Copy,
  MessageSquare,
  Paperclip,
  RotateCcw,
  Save,
  ThumbsUp,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, Navigate, useLocation, useSearchParams } from "react-router";
import {
  Button,
  Card,
  DataBoundary,
  EmptyState,
  FormField,
  Input,
  Modal,
  type ModalController,
  PagedSearchPicker,
  Select,
  Textarea,
  useLeaveModal,
  useModal,
  useModalController,
  useOnModalOpen,
  useToast,
  useUnsavedChanges,
} from "@/client/components";
import {
  BugReportConversation,
  type BugReportMessage,
  mergeMessages,
  type ReplyImage,
} from "@/client/components/BugReportConversation";
import {
  BugReportDetails,
  type BugReportOrganization,
  type BugReportStatus,
  BugReportStatusBadge,
  organizationOf,
  STATUS_ORDER,
  withActivity,
} from "@/client/components/BugReportDetails";
import { DiscardDialog } from "@/client/components/DiscardDialog";
import { EventTime } from "@/client/components/EventTime";
import { HelpPopover } from "@/client/components/HelpPopover";
import {
  FillerDash,
  PagedListBar,
  PagedListBoundary,
  PageFillerRows,
} from "@/client/components/PagedListBoundary";
import { useAuth } from "@/client/contexts/AuthContext";
import { PageLoadError, usePagedList } from "@/client/hooks/usePagedList";
import {
  refreshAdminBugReportSummary,
  useAdminBugReportSummary,
} from "@/client/lib/adminBugReportSummary";
import { api } from "@/client/lib/api";
import { triagePatch } from "@/client/lib/bugReportTriage";
import { settled } from "@/client/lib/settled";
import { hasUnsavedWork } from "@/client/lib/unsavedGuard";
import { cn, formatDateTime, formatRelativeTime } from "@/client/lib/utils";
import { ADMIN_BUG_REPORTS_PAGE_SIZE } from "@/shared/page-limits";

// NOTE: the admin inbox of bug reports (#506, #524, docs/bug-reports.md), the "Reported problems" tab
// of the admin panel: dense rows filtered by status or by a new reply from the reporter, and a detail
// with everything the reporter sent, the conversation with them, and the triage fields only admins
// see (outcome, issue link, internal note).

type AdminReport = NonNullable<
  Awaited<ReturnType<(typeof api.api.admin)["bug-reports"]["get"]>>["data"]
>["reports"][number];

type AdminReportDetail = Extract<
  NonNullable<
    Awaited<
      ReturnType<ReturnType<(typeof api.api.admin)["bug-reports"]>["get"]>
    >["data"]
  >,
  { deliveries: unknown }
>;

type Delivery = AdminReportDetail["deliveries"][number];

type Counts = Record<BugReportStatus, number>;
// NOTE: `organizationId` is the filter the page answered for (null for every organization), so a
// count is shown only while it speaks of the organization picked now (Codex r2 on #1015).
type ListMeta = {
  counts: Counts;
  newReplies: number | undefined;
  organizationId: string | null;
};

// NOTE: fazer-ai/projects#1103, the inbox's views: the reports still waiting on an outcome (the default), every report,
// and the reports whose reporter wrote since an admin last opened them. Kept in the address
// (`?view=`), so a link or a reload shows the same view.
type Filter = "open" | "all" | "newReply";
const VIEW_PARAM = "view";
const OPEN_STATUSES: BugReportStatus[] = ["new", "triaged", "accepted"];

// NOTE: fazer-ai/projects#1103, whether a saved outcome came back as asked. A server from before the outcomes sends
// no `duplicateOf` at all and drops a message or an original, and a duplicate comes back linked,
// resolved at once when its original is.
function recordsOutcome(
  report: { server: { status: BugReportStatus }; admin: object },
  patch: { status: BugReportStatus; message?: string; duplicateOf?: string },
): boolean {
  const sendsNewField =
    patch.message !== undefined || patch.duplicateOf !== undefined;
  if (sendsNewField && !("duplicateOf" in report.admin)) return false;
  const status = report.server.status;
  if (patch.status !== "duplicate") return status === patch.status;
  const { duplicateOf } = report.admin as { duplicateOf: unknown };
  return (
    duplicateOf !== null && (status === "duplicate" || status === "resolved")
  );
}

function filterFrom(value: string | null): Filter {
  return value === "all"
    ? "all"
    : value === "new-replies"
      ? "newReply"
      : "open";
}

export function AdminBugReportsPage() {
  const { t, i18n } = useTranslation();
  const { bugReportsEnabled } = useAuth();
  const summary = useAdminBugReportSummary(bugReportsEnabled);
  // NOTE: fazer-ai/projects#654. One organization's reports, picked from a report's detail; the
  // status chips and their counts then speak of that organization only.
  const [organizationFilter, setOrganizationFilter] =
    useState<BugReportOrganization | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const filter = filterFrom(searchParams.get(VIEW_PARAM));
  const setFilter = (next: Filter) =>
    setSearchParams((params) => {
      if (next === "open") params.delete(VIEW_PARAM);
      else params.set(VIEW_PARAM, next === "all" ? "all" : "new-replies");
      return params;
    });
  const showsNewReplies = !!summary?.newReplies || filter === "newReply";
  const detail = useModalController<AdminReport>();
  const openReport = useRef<string | null>(null);
  openReport.current = detail.isOpen ? (detail.payload?.id ?? null) : null;
  const { showToast } = useToast();
  // NOTE: bumped when the admin opens a report from the list: a linked report answering after that
  // is dropped instead of replacing the one on screen (docs/modals.md, stale responses).
  const listOpens = useRef(0);
  const openFromList = (report: AdminReport) => {
    listOpens.current += 1;
    detail.open(report);
  };

  // NOTE: #684 (docs/pagination.md). A table paged by number (`usePagedList`): a new filter starts
  // from the first page, a page past the end (its last report moved to another status) comes back as
  // the last page there is, only the newest answer lands, and the page size is how many rows fit the
  // screen. The counts per status ride along with each page.
  const listRef = useRef<HTMLDivElement>(null);
  const reports = usePagedList<AdminReport, ListMeta>(
    async ({ page, pageSize }, signal) => {
      const { data, error } = await api.api.admin["bug-reports"].get({
        query: {
          ...(filter === "newReply"
            ? { newReply: "true" as const }
            : filter === "open"
              ? { open: "true" as const }
              : {}),
          ...(organizationFilter
            ? { organizationId: organizationFilter.id }
            : {}),
          page,
          pageSize,
        },
        fetch: { signal },
      });
      if (error || !data) throw new PageLoadError(error?.status ?? null);
      return {
        items: data.reports.map(withActivity),
        total: data.total,
        page: data.page,
        totalPages: data.totalPages,
        // NOTE: a server from before #684 answers no pageSize and reads admin bug reports 20 a page.
        pageSize: data.pageSize ?? ADMIN_BUG_REPORTS_PAGE_SIZE,
        // NOTE: Codex r1 on #1015. `newReplies` within the organization filter; a server from before
        // it answers none, and the chip then falls back to the instance's summary.
        meta: {
          counts: data.counts,
          newReplies: data.newReplies,
          organizationId: organizationFilter?.id ?? null,
        },
      };
    },
    [filter, organizationFilter?.id],
    {
      pageSize: ADMIN_BUG_REPORTS_PAGE_SIZE,
      fitTo: listRef,
      enabled: bugReportsEnabled,
      // NOTE: the New replies chip comes from its own request, and can push the chips onto another line
      // after the rows were measured.
      refitOn: `${showsNewReplies}:${organizationFilter !== null}`,
    },
  );
  // NOTE: the counts of the last page that answered (the hook keeps them while a new filter loads), read
  // in the same render as the rows, so the page fit measures the chips with their numbers. Shown only
  // while they speak of the organization picked now (Codex r3 on #1015).
  const listMeta = reports.meta ?? null;
  const counts =
    listMeta && listMeta.organizationId === (organizationFilter?.id ?? null)
      ? listMeta.counts
      : null;
  // NOTE: with an organization picked, the chip counts that organization's new replies (the list's
  // own count), never the instance's: a positive count there must open a list that holds them.
  const newReplies = organizationFilter
    ? listMeta?.organizationId === organizationFilter.id
      ? listMeta.newReplies
      : undefined
    : (summary?.newReplies ?? listMeta?.newReplies);
  // NOTE: fazer-ai/projects#1103, the view of new replies exists while there is one: with the last one read and its
  // report closed, the list goes back to Open.
  const repliesOver =
    filter === "newReply" &&
    !detail.isOpen &&
    newReplies === 0 &&
    !listMeta?.newReplies;
  useEffect(() => {
    if (!repliesOver) return;
    setSearchParams(
      (params) => {
        params.delete(VIEW_PARAM);
        return params;
      },
      { replace: true },
    );
  }, [repliesOver, setSearchParams]);

  // NOTE: the link a destination's email or webhook carries (?report=<id>) opens that report, read on
  // its own, wherever it sits in the list; the parameter is then dropped from the address. The link of
  // a duplicate to its original (fazer-ai/projects#1103) takes the same way, from inside the modal, which closes first.
  const linked = searchParams.get("report");
  // NOTE: #1378. One per navigation: a notice may lead to the address a failed link left in place.
  const { key: visit } = useLocation();
  // NOTE: a linked report that failed to load for a reason that may pass (network, 5xx, 429) keeps
  // the parameter and shows a retry; only an open, a 404 or the admin moving on drops it.
  const [linkFailed, setLinkFailed] = useState<string | null>(null);
  const [linkAttempt, setLinkAttempt] = useState(0);
  useEffect(() => {
    if (!bugReportsEnabled || !linked) return;
    void linkAttempt;
    void visit;
    let cancelled = false;
    const opensBefore = listOpens.current;
    const dropLink = () =>
      setSearchParams(
        (params) => {
          params.delete("report");
          return params;
        },
        { replace: true },
      );
    void (async () => {
      const { data, error } = await settled(
        api.api.admin["bug-reports"]({
          id: linked,
        }).get(),
      );
      if (cancelled) return;
      if (listOpens.current !== opensBefore) {
        setLinkFailed(null);
        dropLink();
        return;
      }
      if (data && "report" in data) {
        setLinkFailed(null);
        dropLink();
        // NOTE: #1378. Another report starts the open modal over, which drops the reply, the note and the
        // triage being written: with anything unsaved the report on screen stays as it is. Asked now, not
        // on the click, so what was typed while the link loaded counts too.
        const over = openReport.current;
        if (over && over !== data.report.id && hasUnsavedWork()) return;
        detail.open(withActivity(data.report));
        return;
      }
      if (error?.status === 404) {
        setLinkFailed(null);
        dropLink();
        showToast(
          t("adminBugReports.linkGone", "That report no longer exists."),
          "error",
        );
        return;
      }
      // NOTE: #1378. The page's error and its retry are behind a report already open: said over it, and
      // the notice clicked again tries again.
      if (openReport.current) {
        setLinkFailed(null);
        dropLink();
        showToast(
          t("adminBugReports.linkFailed", "Could not open report #{{id}}.", {
            id: linked,
          }),
          "error",
        );
        return;
      }
      setLinkFailed(linked);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    bugReportsEnabled,
    linked,
    linkAttempt,
    visit,
    setSearchParams,
    detail.open,
    showToast,
    t,
  ]);

  if (!bugReportsEnabled) return <Navigate to="/admin" replace />;

  // NOTE: a status the answering instance does not know yet (rolling deploy) counts as none.
  const allCount = counts
    ? STATUS_ORDER.reduce((sum, s) => sum + (counts[s] ?? 0), 0)
    : null;
  const openCount = counts
    ? OPEN_STATUSES.reduce((sum, s) => sum + (counts[s] ?? 0), 0)
    : null;

  const onSaved = (report: AdminReport) => {
    reports.setItems((current) =>
      current.map((r) => (r.id === report.id ? report : r)),
    );
    // NOTE: reads the page on screen again, whatever the filter or page is by now.
    void reports.reload();
    void refreshAdminBugReportSummary();
  };

  const filters: { value: Filter; count: number | null | undefined }[] = [
    { value: "open", count: openCount },
    { value: "all", count: allCount },
    // NOTE: shown while there is something to see, or while it is the filter on screen.
    ...(newReplies || filter === "newReply"
      ? [{ value: "newReply" as const, count: newReplies }]
      : []),
  ];

  return (
    // NOTE: the section the page size is fitted to: the filters, the bar and the rows.
    <div ref={listRef} className="space-y-4">
      {linkFailed && (
        <Card
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <p className="text-sm text-error">
            {t("adminBugReports.linkFailed", "Could not open report #{{id}}.", {
              id: linkFailed,
            })}
          </p>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setLinkFailed(null);
              setLinkAttempt((n) => n + 1);
            }}
          >
            {t("common.retry", "Retry")}
          </Button>
        </Card>
      )}

      {organizationFilter && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-text-secondary">
            {t("adminBugReports.organizationFilter", "Organization:")}{" "}
            <span className="font-medium text-text-primary">
              {organizationFilter.name}
            </span>{" "}
            <span className="text-text-muted">{`(${organizationFilter.slug})`}</span>
          </span>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setOrganizationFilter(null)}
          >
            {t("adminBugReports.allOrganizations", "Every organization")}
          </Button>
        </div>
      )}

      {/* NOTE: the count of reports sits on the filters' line, the pages to its right (fazer-ai/projects#1103). */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <fieldset className="flex flex-wrap gap-1.5">
          <legend className="sr-only">
            {t("adminBugReports.view", "Show")}
          </legend>
          {filters.map(({ value, count }) => {
            const active = filter === value;
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(value)}
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                  {
                    "border-accent bg-accent-soft text-accent": active,
                    "border-border text-text-secondary hover:bg-bg-hover":
                      !active,
                  },
                )}
              >
                {value === "newReply" ? (
                  <>
                    <MessageSquare className="size-3" aria-hidden="true" />
                    {t("adminBugReports.newReplies", "New replies")}
                  </>
                ) : value === "open" ? (
                  t("adminBugReports.open", "Open")
                ) : (
                  t("adminBugReports.all", "All")
                )}
                {count !== undefined && count !== null && (
                  <span className="text-text-muted tabular-nums">{count}</span>
                )}
              </button>
            );
          })}
        </fieldset>

        <PagedListBar
          list={reports}
          label={t("adminBugReports.pages", "Pages of reports")}
          noun={(count) => t("adminBugReports.noun", "reports", { count })}
          className="min-w-0 flex-1"
        />
      </div>

      <PagedListBoundary
        list={reports}
        empty={
          <EmptyState
            icon={Bug}
            title={t("adminBugReports.empty", "No reports here")}
            description={t(
              "adminBugReports.emptyHint",
              "Reports people send from the app or through MCP show up here.",
            )}
          />
        }
      >
        {/* NOTE: fazer-ai/projects#1301. Below 44rem of the list's own width, never the window's, a report's
            two fixed columns leave its text too little room, and the row stacks. */}
        <ul className="@container/reports divide-y divide-border overflow-hidden rounded-lg border border-border bg-bg-primary">
          {reports.items.map((report) => (
            <li key={report.id} data-page-row>
              <ReportRow
                report={report}
                language={i18n.language}
                onOpen={() => openFromList(report)}
              />
            </li>
          ))}
          <PageFillerRows
            as="li"
            className="gap-3 border-b border-border/40 px-3"
            fields={
              <div className="flex w-full flex-col gap-1 pl-4">
                <span className="flex items-start gap-3">
                  <span className="min-w-0 flex-1">
                    <FillerDash className="text-sm" />
                  </span>
                  <span className="shrink-0 text-right @min-[44rem]/reports:w-40">
                    <FillerDash className="text-xs" />
                  </span>
                </span>
                <FillerDash className="text-xs" />
              </div>
            }
          />
        </ul>
      </PagedListBoundary>

      <AdminReportModal
        modal={detail}
        onSaved={onSaved}
        onFilterOrganization={(organization) => {
          setOrganizationFilter(organization);
          detail.close();
        }}
      />
    </div>
  );
}

// NOTE: one report in one dense row (#524): what it is (status, the start of the description), who
// sent it and from where, and how much is attached to it, with the reporter's unread reply marked.
function ReportRow({
  report,
  language,
  onOpen,
}: {
  report: AdminReport;
  language: string;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const { server, context, activity } = report;
  const reporter = server.reporter.name
    ? `${server.reporter.name} <${server.reporter.email}>`
    : server.reporter.email;
  const origin = server.mcpClient
    ? t("adminBugReports.row.mcp", "MCP · {{name}}", {
        name: server.mcpClient.name,
      })
    : t("adminBugReports.row.app", "App");
  const organization = organizationOf(server);
  const meta = [
    organization?.name,
    reporter,
    origin,
    context.route,
    context.browser,
  ].filter((part): part is string => !!part);
  return (
    // NOTE: fazer-ai/projects#1103, the number and the description open the row at its left, and the status goes on
    // the line under them with who reported it, so no column wide enough for the longest status pushes
    // the description to the middle of the row.
    <button
      type="button"
      onClick={onOpen}
      className="hover:bg-bg-hover flex w-full items-start gap-2 px-3 py-2 text-left"
    >
      <span
        className={cn("mt-1.5 size-2 shrink-0 rounded-full", {
          "bg-accent-solid": activity.newReply,
          "bg-transparent": !activity.newReply,
        })}
        aria-hidden="true"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-start gap-3">
          <p className="text-text-primary line-clamp-2 min-w-0 flex-1 text-sm break-words">
            {activity.newReply && (
              <span className="sr-only">
                {t(
                  "adminBugReports.row.newReply",
                  "New reply from the reporter.",
                )}{" "}
              </span>
            )}
            <span className="text-text-muted tabular-nums">{`#${report.id}`}</span>
            {` · ${report.description}`}
          </p>
          {/* NOTE: a fixed width from `@3xl`, so the description keeps its width from one page to the
              next whatever the counts and the relative time read (#684). */}
          <div className="text-text-muted flex shrink-0 items-center justify-end gap-3 pt-0.5 text-xs @min-[44rem]/reports:w-40">
            {report.attachments.length > 0 && (
              <span className="inline-flex items-center gap-0.5">
                <Paperclip className="size-3" aria-hidden="true" />
                <span className="sr-only">
                  {t("adminBugReports.row.images", "Images:")}
                </span>
                {report.attachments.length}
              </span>
            )}
            {activity.messages > 0 && (
              <span
                className={cn("inline-flex items-center gap-0.5", {
                  "text-accent font-medium": activity.newReply,
                })}
              >
                <MessageSquare className="size-3" aria-hidden="true" />
                <span className="sr-only">
                  {t("adminBugReports.row.messages", "Replies:")}
                </span>
                {activity.messages}
              </span>
            )}
            <time
              dateTime={activity.lastActivityAt}
              className="whitespace-nowrap"
            >
              <span className="sr-only">
                {formatDateTime(activity.lastActivityAt, language)}
              </span>
              <span aria-hidden="true">
                {formatRelativeTime(activity.lastActivityAt, language)}
              </span>
            </time>
          </div>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <BugReportStatusBadge status={server.status} />
          <p className="text-text-muted min-w-0 truncate text-xs">
            {meta.join(" · ")}
          </p>
        </div>
      </div>
    </button>
  );
}

function AdminReportModal({
  modal,
  onSaved,
  onFilterOrganization,
}: {
  modal: ModalController<AdminReport>;
  onSaved: (report: AdminReport) => void;
  onFilterOrganization: (organization: BugReportOrganization) => void;
}) {
  const { t } = useTranslation();
  return (
    <Modal
      modal={modal}
      size="xl"
      title={t("adminBugReports.detailTitle", "Report #{{id}}", {
        id: modal.payload?.id ?? "",
      })}
      description={t(
        "adminBugReports.detailDescription",
        "Everything the reporter sent, the conversation with them, and the triage fields only the instance operator sees.",
      )}
    >
      <AdminReportBody
        onSaved={onSaved}
        onFilterOrganization={onFilterOrganization}
      />
    </Modal>
  );
}

// NOTE: the deliveries and the conversation of the report on screen, read together; `reload` reads
// them again after a reply or an issue attempt.
function useReportDetail(reportId: string | null, refreshKey: string) {
  const [state, setState] = useState<{
    key: string;
    data: AdminReportDetail | null;
    failed: number | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = `${reportId}:${refreshKey}:${attempt}`;
  useEffect(() => {
    if (!reportId) return;
    let cancelled = false;
    void (async () => {
      const { data, error } = await settled(
        api.api.admin["bug-reports"]({ id: reportId }).get(),
      );
      if (cancelled) return;
      if (data && "deliveries" in data) {
        // NOTE: an instance still on the previous version answers without the conversation and the
        // activity (rolling deploy, see withActivity).
        setState({
          key,
          data: {
            ...data,
            report: withActivity(data.report),
            messages: data.messages ?? [],
          },
          failed: null,
        });
      } else {
        // NOTE: a failed read again keeps what this same report showed; another report's never.
        setState((current) => ({
          key,
          data: current?.key.startsWith(`${reportId}:`) ? current.data : null,
          failed: error?.status ?? 0,
        }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reportId, key]);
  // NOTE: what was read for another report never shows on this one.
  const forThis = state?.key.startsWith(`${reportId}:`) ? state : null;
  return {
    data: forThis?.data ?? null,
    failed: forThis?.failed ?? null,
    retry: () => setAttempt((n) => n + 1),
    // NOTE: a reply the server stored shows at once, whatever the read that follows it answers.
    append: (message: BugReportMessage) =>
      setState((current) =>
        current?.data && current.key.startsWith(`${reportId}:`)
          ? {
              ...current,
              data: {
                ...current.data,
                // NOTE: by id: a refresh that ran while the POST waited for its email may already hold it.
                messages: mergeMessages([message], current.data.messages),
              },
            }
          : current,
      ),
  };
}

function AdminReportBody({
  onSaved,
  onFilterOrganization,
}: {
  onSaved: (report: AdminReport) => void;
  onFilterOrganization: (organization: BugReportOrganization) => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const modal = useModal<AdminReport>();
  const report = modal.payload;
  const [note, setNote] = useState("");
  const [issueUrl, setIssueUrl] = useState("");
  // NOTE: a triage save and an issue creation never run together: both write the report's issue
  // link, and the later answer would put back the value the other replaced.
  const [issueBusy, setIssueBusy] = useState(false);
  // NOTE: the report whose issue form holds text not yet sent (fazer-ai/projects#1103).
  const [issueDraftFor, setIssueDraftFor] = useState<string | null>(null);
  // NOTE: bumped after every issue attempt, failed ones included (each is a delivery record), and
  // after every reply or notice about this report, so the deliveries and the conversation are read again.
  const [issueAttempts, setIssueAttempts] = useState(0);
  const [replies, setReplies] = useState(0);
  // NOTE: one per opening, so reopening the same report reads its conversation again.
  const [openings, setOpenings] = useState(0);
  const [saving, setSaving] = useState(false);
  // NOTE: an outcome in flight (fazer-ai/projects#1103): the note, the issue link and an issue wait for it, since its
  // answer moves the status under them.
  const [outcomeBusy, setOutcomeBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState<AdminReport | null>(null);
  // NOTE: one per opening (docs/modals.md, async flows): a save that answers after the modal was
  // closed, or reopened on another report, must not write into what is on screen now.
  const session = useRef(0);

  const fill = (r: AdminReport) => {
    setCurrent(r);
    setNote(r.admin.internalNote ?? "");
    setIssueUrl(r.admin.issueUrl ?? "");
  };

  // NOTE: a save answers with the whole report, which may carry what another admin changed meanwhile.
  // An input still showing the value it was loaded with follows the new one; an input the admin edited
  // keeps the edit. `force` names the inputs this save wrote, which always take the saved value.
  const rebase = (
    saved: AdminReport,
    previous: AdminReport,
    force: { triage?: boolean },
  ) => {
    setCurrent(saved);
    const follow = (input: string, was: string | null, now: string | null) =>
      input === (was ?? "") ? (now ?? "") : input;
    if (force.triage) {
      setIssueUrl(saved.admin.issueUrl ?? "");
      setNote(saved.admin.internalNote ?? "");
    } else {
      setIssueUrl((value) =>
        follow(value, previous.admin.issueUrl, saved.admin.issueUrl),
      );
      setNote((value) =>
        follow(value, previous.admin.internalNote, saved.admin.internalNote),
      );
    }
  };

  const start = (opened: AdminReport | undefined) => {
    session.current += 1;
    setOpenings((n) => n + 1);
    if (!opened) return;
    fill(opened);
    setError(null);
    setSaving(false);
    // NOTE: an issue attempt of the previous opening clears only its own opening's busy state.
    setIssueBusy(false);
    setOutcomeBusy(false);
  };
  const openedWith = useRef<AdminReport | null>(null);
  useOnModalOpen(modal, () => {
    openedWith.current = modal.payload ?? null;
    start(modal.payload);
    return () => {
      openedWith.current = null;
    };
  });
  // NOTE: #1378. A notice clicked with a report on screen opens its link over the open modal, which is
  // no new opening for `useOnModalOpen`. The same report is read again; another one starts over, before
  // the screen is painted: the title is already the new one's, and the reply, the note and the triage
  // are sent to the report this body holds.
  useLayoutEffect(() => {
    const before = openedWith.current;
    if (!report || !before || before === report) return;
    openedWith.current = report;
    if (before.id === report.id) setReplies((n) => n + 1);
    else start(report);
  });

  const shown = current ?? report;
  // NOTE: read once the opening registered, so each opening reads it exactly once.
  const detail = useReportDetail(
    openings > 0 ? (shown?.id ?? null) : null,
    `${shown?.admin.issueUrl ?? ""}:${issueAttempts}:${replies}:${openings}`,
  );
  // NOTE: what is read is what the detail just loaded, not the row the modal opened from: a reply
  // that arrived after the list was read is on screen now, so it is the one acknowledged. Opening it is
  // reading it, for every admin; once per loaded reply.
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const shownId = useRef<string | null>(null);
  shownId.current = shown?.id ?? null;
  // NOTE: the report as it is now, for an answer that lands after another save changed it: a reply or
  // an issue applies its own change on top of this, never on the snapshot it started from.
  const latest = useRef(shown);
  latest.current = shown;
  const acknowledged = useRef<string | null>(null);
  // NOTE: the read this opening sent, and whether the server says it takes a New report out of New.
  const ownRead = useRef<{ id: string; triages: Promise<boolean> } | null>(
    null,
  );
  // NOTE: a read that failed (429, 503, network) forgets its mark and is tried again a few seconds
  // later, up to three times per loaded reply; a refresh of the detail starts over.
  const [ackRetry, setAckRetry] = useState(0);
  const ackFailures = useRef<{ mark: string; count: number } | null>(null);
  const loaded = detail.data?.report ?? null;
  // NOTE: up to the newest message on screen, so a reply that lands after this read stays new.
  const loadedUpTo = detail.data?.messages.at(-1)?.createdAt;
  const lastReporterAt = detail.data?.messages.findLast(
    (m) => m.role === "reporter",
  )?.createdAt;
  const isOpen = modal.isOpen;
  const openedId = report?.id ?? null;
  // NOTE: the detail read is the report as it is now, newer than the list row the modal opened from
  // (another admin may have moved it meanwhile). Each loaded copy rebases the form once (#532): an
  // untouched input follows it, an edited one keeps the edit, as after a save.
  const rebasedFrom = useRef<AdminReport | null>(null);
  useEffect(() => {
    if (!isOpen || !loaded || loaded.id !== openedId) return;
    if (rebasedFrom.current === loaded) return;
    rebasedFrom.current = loaded;
    const now = latest.current;
    if (!now || now.id !== loaded.id) return;
    // NOTE: a read that left before a save answers with the row as it was before it; the save's copy
    // is newer, and rebasing onto the read would put the old status back on screen.
    if (Date.parse(loaded.admin.updatedAt) < Date.parse(now.admin.updatedAt))
      return;
    rebase(loaded, now, {});
  });
  useEffect(() => {
    // NOTE: a detail that answers after the modal closed (during its exit animation) was never on
    // screen, so it acknowledges nothing.
    if (!isOpen || !loaded) return;
    // NOTE: a detail of the report this modal showed before (answered after it was closed) stays in
    // place until the opening below fills the new one; it is not what this opening is showing.
    if (loaded.id !== openedId) return;
    if (!loaded.activity.newReply) {
      // NOTE: read already by another admin or another tab: the row and the modal's copy drop their
      // marker too, or the inbox would show it for good.
      const now = latest.current;
      if (now?.id === loaded.id && now.activity.newReply) {
        onSavedRef.current({
          ...now,
          activity: { ...now.activity, newReply: false },
        });
        setCurrent((c) =>
          c && c.id === loaded.id
            ? { ...c, activity: { ...c.activity, newReply: false } }
            : c,
        );
      }
      // NOTE: fazer-ai/projects#1103, a report still New is read all the same: the first opening triages it.
      if (loaded.server.status !== "new") return;
    }
    // NOTE: keyed by the newest reporter message loaded too, which carries the database's clock (#537): a
    // report created on a node whose clock ran ahead keeps that future time as its last activity
    // across later replies, so the activity alone would take a newly loaded reply as acknowledged.
    const mark = `${loaded.id}:${loaded.activity.lastActivityAt}:${lastReporterAt ?? ""}`;
    void ackRetry;
    if (acknowledged.current === mark) return;
    acknowledged.current = mark;
    const failed = () => {
      if (acknowledged.current === mark) acknowledged.current = null;
      const failures =
        ackFailures.current?.mark === mark ? ackFailures.current.count + 1 : 1;
      ackFailures.current = { mark, count: failures };
      if (failures < 3) setTimeout(() => setAckRetry((n) => n + 1), 3000);
    };
    const reading = api.api.admin["bug-reports"]({ id: loaded.id }).read.post(
      loadedUpTo ? { upTo: loadedUpTo } : {},
    );
    ownRead.current = {
      id: loaded.id,
      triages: reading.then(
        ({ data }) =>
          !!data && "read" in data && typeof data.triaged === "boolean",
        () => false,
      ),
    };
    void reading.then(({ data }) => {
      if (!data || !("read" in data)) {
        failed();
        return;
      }
      // NOTE: a server from before #1103 answers without `triaged`. From one that has it no report is
      // still New after a read: `false` says another opening triaged it first.
      const triaged = typeof data.triaged === "boolean";
      // NOTE: only the flag changes, and a New report's status, on the report as it is now (a save or a reply may have answered while this read was in flight).
      const read = (r: AdminReport): AdminReport => ({
        ...r,
        activity: { ...r.activity, newReply: false },
        ...(triaged && r.server.status === "new"
          ? { server: { ...r.server, status: "triaged" as const } }
          : {}),
      });
      const now = latest.current?.id === loaded.id ? latest.current : loaded;
      onSavedRef.current(read(now));
      // NOTE: and on the modal's own copy, so a reply sent next does not bring the marker back.
      setCurrent((c) => (c && c.id === loaded.id ? read(c) : c));
      if (data.triaged) void refreshAdminBugReportSummary();
    }, failed);
  }, [isOpen, loaded, loadedUpTo, lastReporterAt, ackRetry, openedId]);
  // NOTE: against the last saved values, so a closed modal with an unsaved note or link asks first.
  const dirty =
    !!shown &&
    (note !== (shown.admin.internalNote ?? "") ||
      issueUrl !== (shown.admin.issueUrl ?? ""));
  useUnsavedChanges(dirty);
  if (!shown) return null;

  // NOTE: the note and the issue link save together, and only what changed (fazer-ai/projects#1103): an outcome moves
  // the status on its own buttons, so this save never carries one.
  const save = async () => {
    const mine = session.current;
    setSaving(true);
    setError(null);
    const loaded = { status: shown.server.status, ...shown.admin };
    try {
      const { data, error: failure } = await settled(
        api.api.admin["bug-reports"]({
          id: shown.id,
        }).patch(
          triagePatch(loaded, {
            status: loaded.status,
            internalNote: note,
            issueUrl,
            resolvedVersion: loaded.resolvedVersion ?? "",
          }),
        ),
      );
      if (mine !== session.current) {
        if (data && "report" in data) onSaved(withActivity(data.report));
        return;
      }
      if (!data || !("report" in data)) {
        const value = failure?.value as { error?: string } | undefined;
        setError(
          value?.error ?? t("adminBugReports.saveFailed", "Could not save."),
        );
        return;
      }
      const saved = withActivity(data.report);
      // NOTE: the inputs take the saved values (the trimmed note), so the next save compares against
      // what was recorded. Against the form's baseline as it is now, not the one this save started from
      // (#532).
      rebase(saved, latest.current?.id === saved.id ? latest.current : shown, {
        triage: true,
      });
      onSaved(saved);
      showToast(
        t("adminBugReports.saved", "Saved."),
        "success",
        "admin-bug-report-saved",
      );
    } finally {
      if (mine === session.current) setSaving(false);
    }
  };

  const reply = async (
    body: string,
    images: ReplyImage[],
  ): Promise<boolean> => {
    const mine = session.current;
    const { data, error: failure } = await settled(
      api.api.admin["bug-reports"]({ id: shown.id }).messages.post({
        body,
        attachments: images,
      }),
    );
    if (!data || !("message" in data)) {
      const value = failure?.value as { error?: string } | undefined;
      showToast(
        value?.error ??
          t("adminBugReports.replyFailed", "Could not send the reply."),
        "error",
        "admin-bug-report-reply",
      );
      return false;
    }
    const createdAt = data.message.createdAt;
    const bump = (r: AdminReport): AdminReport => ({
      ...r,
      activity: {
        ...r.activity,
        messages: r.activity.messages + 1,
        lastActivityAt: createdAt,
      },
    });
    const base = latest.current?.id === shown.id ? latest.current : shown;
    onSaved(bump(base));
    if (mine === session.current) {
      setCurrent((c) => (c && c.id === shown.id ? bump(c) : c));
      detail.append(data.message);
      setReplies((n) => n + 1);
    }
    showToast(
      data.notice === "sent"
        ? t(
            "adminBugReports.replySent",
            "Sent. The reporter got it by email and sees it in their reports.",
          )
        : data.notice === "skipped"
          ? t(
              "adminBugReports.replyMailOff",
              "Sent. Mail is off on this instance: the reporter sees it in their reports only.",
            )
          : data.notice === "opted_out"
            ? t(
                "adminBugReports.replyMailOptedOut",
                "Sent. The reporter does not get emails about their reports, so they see it in the app only.",
              )
            : t(
                "adminBugReports.replyMailFailed",
                "Sent, but the email failed: the reporter sees it in their reports only.",
              ),
      data.notice === "failed" ? "warning" : "success",
      "admin-bug-report-reply",
    );
    return true;
  };

  const messages: BugReportMessage[] | null = detail.data?.messages ?? null;

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-6">
        <BugReportDetails
          report={shown}
          viewer="admin"
          onFilterOrganization={onFilterOrganization}
        />
        <Deliveries
          deliveries={detail.data?.deliveries ?? null}
          failed={detail.failed}
          onRetry={detail.retry}
        />
      </div>

      <div className="flex min-w-0 flex-col gap-6">
        {/* NOTE: keyed by the opening, so a form left open on another report never carries over. */}
        <OutcomeBar
          key={`outcome-${shown.id}-${openings}`}
          report={shown}
          blocked={saving || issueBusy}
          triagedByOpening={async () =>
            ownRead.current?.id === shown.id && (await ownRead.current.triages)
          }
          // NOTE: each outcome carries the opening it started in (docs/modals.md, async flows): an
          // answer for an opening that is over only updates the list, and never unlocks or edits the
          // one on screen now.
          onStart={() => {
            setOutcomeBusy(true);
            return session.current;
          }}
          onDone={(opening) => {
            if (opening === session.current) setOutcomeBusy(false);
          }}
          onSaved={(saved, previous, opening) => {
            if (opening !== session.current || saved.id !== shownId.current) {
              onSaved(saved);
              return;
            }
            // NOTE: the status follows the outcome; a note or link being edited stays.
            rebase(
              saved,
              latest.current?.id === saved.id ? latest.current : previous,
              {},
            );
            onSaved(saved);
            // NOTE: an outcome with a message adds it to the conversation.
            setReplies((n) => n + 1);
          }}
        />

        {/* NOTE: set apart from the reply on purpose (#524): on a different surface, with "only admins"
            in the label and its own Save, so nobody types for the reporter here. */}
        <section className="border-border bg-bg-tertiary flex flex-col gap-3 rounded-md border border-dashed p-3">
          {/* NOTE: frozen while a save is in flight: the answer replaces the inputs with the saved
              values, which would silently drop an edit made in between. */}
          <fieldset
            disabled={saving || issueBusy || outcomeBusy}
            className="flex min-w-0 flex-col gap-3"
          >
            <FormField
              label={t(
                "adminBugReports.noteLabel",
                "Internal note · only the operator sees it",
              )}
              helperText={t(
                "adminBugReports.noteHelp",
                "Never sent to the reporter, by email or on their screen.",
              )}
            >
              <Textarea
                value={note}
                onChange={(event) => setNote(event.target.value)}
                rows={3}
              />
            </FormField>
            <FormField label={t("adminBugReports.issueUrl", "Issue link")}>
              <Input
                type="url"
                value={issueUrl}
                onChange={(event) => setIssueUrl(event.target.value)}
                placeholder="https://"
              />
            </FormField>
          </fieldset>
          {error && (
            <p role="alert" className="text-error text-sm">
              {error}
            </p>
          )}
          <div className="flex justify-end">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void save()}
              loading={saving}
              disabled={issueBusy || outcomeBusy || !dirty}
            >
              {t("common.save", "Save")}
            </Button>
          </div>
        </section>

        {/* NOTE: an issue is created while the report still waits on an outcome (fazer-ai/projects#1103). Keyed by the
            report: the modal is reused when another report opens before the exit animation ends, and
            a pending issue request of the previous report may not carry over. */}
        {/* NOTE: an issue being written stays on screen when the report gets an outcome, so its
            text is not dropped without the discard confirmation. */}
        {(OPEN_STATUSES.includes(shown.server.status) ||
          issueDraftFor === shown.id) && (
          <TrackerIssue
            key={`issue-${shown.id}`}
            report={shown}
            // NOTE: from the detail read again after each attempt, not from the row being edited: an
            // attempt that just ended unknown, or a refusal that cleared one, shows without a reopen.
            attemptPending={
              !!(detail.data ?? { report: shown }).report.admin.issueAttemptAt
            }
            blocked={saving || outcomeBusy}
            onDraft={(dirty) =>
              setIssueDraftFor((id) =>
                dirty ? shown.id : id === shown.id ? null : id,
              )
            }
            // NOTE: each attempt carries the opening it started in (docs/modals.md, async flows), so
            // an answer for a report this modal no longer shows (closed, or reopened on another, maybe
            // with an attempt of its own) can tell itself apart from the one on screen.
            onStart={() => {
              setIssueBusy(true);
              return session.current;
            }}
            onDone={(opening) => {
              if (opening === session.current) setIssueBusy(false);
              setIssueAttempts((n) => n + 1);
            }}
            onCreated={(issueUrl, opening) => {
              // NOTE: created for a report this modal no longer shows: the list learns the link, the
              // editor on screen is left alone.
              const withLink = (r: AdminReport): AdminReport => ({
                ...r,
                admin: { ...r.admin, issueUrl },
              });
              const base =
                latest.current?.id === shown.id ? latest.current : shown;
              if (opening !== session.current) {
                onSaved(withLink(base));
                return;
              }
              // NOTE: only the issue link and its saved baseline change; a note being edited stays
              // as typed.
              setCurrent((c) => (c && c.id === shown.id ? withLink(c) : c));
              setIssueUrl(issueUrl);
              onSaved(withLink(base));
            }}
          />
        )}

        {/* NOTE: a failed read shows with a retry even over a conversation already on screen, so a
            refresh that failed after a reply is never silent. */}
        {detail.failed !== null && (
          <DataBoundary
            bare
            loading={false}
            error
            errorStatus={detail.failed || null}
            errorLabel={t(
              "adminBugReports.conversationFailed",
              "Could not load the conversation.",
            )}
            onRetry={detail.retry}
          >
            {null}
          </DataBoundary>
        )}
        {(detail.data || detail.failed === null) && (
          <BugReportConversation
            reportId={shown.id}
            key={`conversation-${shown.id}-${openings}`}
            messages={messages}
            viewer="admin"
            composerLabel={t(
              "adminBugReports.replyLabel",
              "Reply to the reporter",
            )}
            composerHelp={t(
              "adminBugReports.replyHelp",
              "The reporter sees this in their reports and is told of it on the channels they keep on.",
            )}
            onSend={reply}
            disabled={!detail.data}
          />
        )}
      </div>
    </div>
  );
}

type Outcome = "resolved" | "awaiting_release" | "duplicate" | "not_a_bug";

// NOTE: fazer-ai/projects#1103, the outcomes of a report waiting on one, each a button with what the reporter gets in a
// sentence; the four that close it ask for their one field first, Accept moves it at once and keeps it
// open. A closed report shows its outcome in one line instead, with Reopen.
function OutcomeBar({
  report,
  blocked,
  triagedByOpening,
  onStart,
  onDone,
  onSaved,
}: {
  report: AdminReport;
  blocked: boolean;
  // NOTE: whether opening this report took it out of New, once the server said so.
  triagedByOpening: () => Promise<boolean>;
  onStart: () => number;
  onDone: (opening: number) => void;
  onSaved: (
    report: AdminReport,
    previous: AdminReport,
    opening: number,
  ) => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const leave = useLeaveModal();
  const [form, setForm] = useState<Exclude<Outcome, "resolved"> | null>(null);
  // NOTE: the outcome being saved, so only its button spins.
  const [pending, setPending] = useState<Outcome | "accepted" | null>(null);
  // NOTE: fazer-ai/projects#1103, the status the form opened on: the save sends it, and the server refuses it (409)
  // when another admin moved the report since.
  const [seen, setSeen] = useState<BugReportStatus | null>(null);
  const [text, setText] = useState("");
  const [original, setOriginal] = useState<string | null>(null);
  // NOTE: the outcome clicked with a reply typed, waiting for the answer to "Discard changes?".
  const [asking, setAsking] = useState<{
    value: Outcome | "accepted";
    seen: BugReportStatus;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // NOTE: a message typed or an original chosen in a form is guarded like any unsaved input
  // (docs/unsaved-changes.md).
  const draft = form !== null && (text.trim() !== "" || original !== null);
  useUnsavedChanges(draft);
  const status = report.server.status;
  // NOTE: fazer-ai/projects#1103, a report another admin closed while this form held text keeps the form on screen
  // with a notice, so what was typed is not hidden until it is sent or discarded.
  const closedMeanwhile = draft && !OPEN_STATUSES.includes(status);

  const submit = async (
    patch: {
      status: "triaged" | "accepted" | Outcome;
      releaseNote?: string;
      message?: string;
      duplicateOf?: string;
      expectedStatus: BugReportStatus;
    },
    done: string,
  ) => {
    setBusy(true);
    const opening = onStart();
    setError(null);
    try {
      // NOTE: an outcome chosen on a New report before its opening answered: that move is nobody else's.
      const expectedStatus =
        patch.expectedStatus === "new" && (await triagedByOpening())
          ? "triaged"
          : patch.expectedStatus;
      const { data, error: failure } = await settled(
        api.api.admin["bug-reports"]({ id: report.id }).outcome.post({
          ...patch,
          expectedStatus,
        }),
      );
      if (!data || !("report" in data)) {
        const value = failure?.value as { error?: string } | undefined;
        setError(
          value?.error ?? t("adminBugReports.saveFailed", "Could not save."),
        );
        return;
      }
      // NOTE: fazer-ai/projects#1103, a server from before the outcomes (a rolling deploy) answers without the link
      // and drops a message or an original it does not know. The form stays open with what was
      // typed, so it is not lost, and a reload shows what the server kept.
      if (!recordsOutcome(data.report, patch)) {
        setError(
          t(
            "adminBugReports.outcomeIncomplete",
            "The server did not record the whole outcome. Reload the page and check the report.",
          ),
        );
        return;
      }
      setForm(null);
      setText("");
      setOriginal(null);
      onSaved(withActivity(data.report), report, opening);
      const notice = data.notice;
      showToast(
        notice === "sent"
          ? t("adminBugReports.outcomeSent", "Saved. The reporter was emailed.")
          : notice === "skipped"
            ? t(
                "adminBugReports.savedMailOff",
                "Saved. Mail is off on this instance: the reporter is told in the app only.",
              )
            : notice === "opted_out"
              ? t(
                  "adminBugReports.savedMailOptedOut",
                  "Saved. The reporter does not get emails about their reports, so they see the update in the app only.",
                )
              : notice === "failed"
                ? t(
                    "adminBugReports.savedMailFailed",
                    "Saved, but the email failed: the reporter is told in the app only.",
                  )
                : done,
        notice === "failed" ? "warning" : "success",
        "admin-bug-report-saved",
      );
    } finally {
      setBusy(false);
      onDone(opening);
    }
  };

  const saved = t("adminBugReports.saved", "Saved.");

  if (!OPEN_STATUSES.includes(status) && !closedMeanwhile) {
    const originalLink = (id: string) => {
      const params = new URLSearchParams(searchParams);
      params.set("report", id);
      return `?${params.toString()}`;
    };
    const duplicateOf = report.admin.duplicateOf ?? null;
    return (
      <section
        data-outcome
        className="border-border flex flex-col gap-3 rounded-md border p-3"
      >
        <h3 className="text-text-primary text-sm font-semibold">
          {t("adminBugReports.outcome.title", "Outcome")}
        </h3>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-text-primary text-sm">
            {status === "resolved" && report.admin.resolvedVersion ? (
              t(
                "adminBugReports.outcome.resolvedLine",
                "Resolved in version {{version}}.",
                { version: report.admin.resolvedVersion },
              )
            ) : status === "resolved" ? (
              t("adminBugReports.outcome.resolvedPlain", "Resolved.")
            ) : status === "awaiting_release" ? (
              t(
                "adminBugReports.outcome.awaitingLine",
                "Fixed. Waiting for the version after {{version}}.",
                { version: report.admin.markedVersion ?? "?" },
              )
            ) : status === "duplicate" && duplicateOf ? (
              <>
                {t("adminBugReports.outcome.duplicateLine", "Duplicate of")}{" "}
                <Link
                  to={originalLink(duplicateOf.id)}
                  className="text-accent underline"
                  // NOTE: the original opens in this modal, so a draft typed here asks first.
                  onClick={(event) => {
                    event.preventDefault();
                    const id = duplicateOf.id;
                    void leave(() =>
                      setSearchParams((params) => {
                        params.set("report", id);
                        return params;
                      }),
                    );
                  }}
                >
                  {`#${duplicateOf.id}`}
                </Link>
              </>
            ) : status === "duplicate" ? (
              t("adminBugReports.outcome.duplicateGone", "Duplicate.")
            ) : (
              t("adminBugReports.outcome.notABugLine", "Not a bug.")
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            {/* NOTE: a report marked fixed is resolved from here at once. Reopening it first would let its duplicates go. */}
            {status === "awaiting_release" && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setPending("resolved");
                  void submit(
                    { status: "resolved", expectedStatus: status },
                    saved,
                  );
                }}
                loading={busy && pending === "resolved"}
                disabled={blocked || busy}
              >
                <CircleCheck aria-hidden="true" />
                {t("adminBugReports.outcome.resolved", "Resolved")}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setPending(null);
                void submit(
                  { status: "triaged", expectedStatus: status },
                  t("adminBugReports.outcome.reopened", "Reopened."),
                );
              }}
              loading={busy && pending === null}
              disabled={blocked || busy}
            >
              <RotateCcw aria-hidden="true" />
              {t("adminBugReports.outcome.reopen", "Reopen")}
            </Button>
          </div>
        </div>
        {error && (
          <p role="alert" className="text-error text-sm">
            {error}
          </p>
        )}
      </section>
    );
  }

  const choices: {
    value: Outcome | "accepted";
    icon: React.ReactNode;
    label: string;
    // What the reporter is told, said before the click.
    effect: string;
  }[] = [
    {
      value: "resolved",
      icon: <CircleCheck aria-hidden="true" />,
      label: t("adminBugReports.outcome.resolved", "Resolved"),
      effect: t(
        "adminBugReports.outcome.resolvedEffect",
        "Tells the reporter, and the reporters of its duplicates.",
      ),
    },
    {
      value: "awaiting_release",
      icon: <Clock aria-hidden="true" />,
      label: t(
        "adminBugReports.outcome.nextVersion",
        "Fix in the next version",
      ),
      effect: t(
        "adminBugReports.outcome.nextVersionEffect",
        "Tells the reporter that the fix is coming, and again when the version is live.",
      ),
    },
    {
      value: "duplicate",
      icon: <Copy aria-hidden="true" />,
      label: t("adminBugReports.outcome.duplicate", "Duplicate"),
      effect: t(
        "adminBugReports.outcome.duplicateEffect",
        "Tells the reporter that it follows another report, and again when that one is resolved.",
      ),
    },
    {
      value: "not_a_bug",
      icon: <CircleX aria-hidden="true" />,
      label: t("adminBugReports.outcome.notABug", "Not a bug"),
      effect: t(
        "adminBugReports.outcome.notABugEffect",
        "Tells the reporter, with your reply if you write one.",
      ),
    },
    ...(status === "accepted"
      ? []
      : [
          {
            value: "accepted" as const,
            icon: <ThumbsUp aria-hidden="true" />,
            label: t("adminBugReports.outcome.accept", "Accept"),
            effect: t(
              "adminBugReports.outcome.acceptEffect",
              "Tells the reporter. The report stays open.",
            ),
          },
        ]),
  ];

  // NOTE: fazer-ai/projects#1103, opening a New report triages it while a form may already be open, and that move is
  // nobody's outcome.
  const expectedFrom = (from: BugReportStatus): BugReportStatus =>
    from === "new" && status === "triaged" ? "triaged" : from;
  const expectedStatus = expectedFrom(seen ?? status);
  // NOTE: Only these two outcomes have the reply field, and leaving them clears it.
  const losesReply = (value: (typeof choices)[number]["value"]) =>
    text.trim() !== "" &&
    (value === form || (value !== "not_a_bug" && value !== "awaiting_release"));
  // NOTE: `from` is the status on screen at the click, which another admin may change while the
  // confirmation is open.
  const choose = (
    value: (typeof choices)[number]["value"],
    from: BugReportStatus,
  ) => {
    setError(null);
    if (value === "accepted" || value === "resolved") {
      // NOTE: an open form closes only once the save went through (submit), so a failed one
      // neither hides what was typed nor leaves it unguarded.
      setPending(value);
      void submit({ status: value, expectedStatus: expectedFrom(from) }, saved);
      return;
    }
    if (form === value) {
      setForm(null);
      setText("");
      setOriginal(null);
      return;
    }
    if (value === "duplicate") setText("");
    setSeen(from);
    setForm(value);
  };
  const save = () => {
    if (form === "awaiting_release") {
      void submit(
        {
          status: "awaiting_release",
          expectedStatus,
          ...(text.trim() ? { releaseNote: text } : {}),
        },
        t(
          "adminBugReports.markedFixed",
          "Marked fixed. The reporter is told when the next version starts.",
        ),
      );
    } else if (form === "duplicate") {
      if (original === null) return;
      void submit(
        { status: "duplicate", duplicateOf: original, expectedStatus },
        saved,
      );
    } else if (form === "not_a_bug") {
      void submit(
        {
          status: "not_a_bug",
          expectedStatus,
          ...(text.trim() ? { message: text } : {}),
        },
        saved,
      );
    }
  };

  // NOTE: fazer-ai/projects#1103, one row of outcomes that never changes. Resolved and Accept save at once; the other
  // three open their field below the row with one Save, and choosing another outcome (or the same one
  // again) closes it, so there is no Cancel.
  return (
    <section
      data-outcome
      className="border-border flex flex-col gap-3 rounded-md border p-3"
    >
      <h3 className="text-text-primary flex items-center gap-1.5 text-sm font-semibold">
        {t("adminBugReports.outcome.title", "Outcome")}
        <HelpPopover
          label={t("adminBugReports.outcome.title", "Outcome")}
          content={
            <dl className="flex flex-col gap-2">
              {choices.map((choice) => (
                <div key={choice.value}>
                  <dt className="font-semibold">{choice.label}</dt>
                  <dd>{choice.effect}</dd>
                </div>
              ))}
              <div>
                <dd>
                  {t(
                    "adminBugReports.outcome.emailNote",
                    "Everyone is told in the app. Resolved, Duplicate and Not a bug also go by email to those who turned it on.",
                  )}
                </dd>
              </div>
            </dl>
          }
        />
      </h3>
      {closedMeanwhile && (
        <p role="status" className="text-warning text-sm">
          {t(
            "adminBugReports.outcome.closedMeanwhileLeave",
            "Another operator closed this report meanwhile. Copy what you wrote before you leave.",
          )}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {choices.map((choice) => {
          const direct =
            choice.value === "accepted" || choice.value === "resolved";
          const chosen = form === choice.value;
          return (
            <Button
              key={choice.value}
              variant={chosen ? "primary" : "secondary"}
              size="sm"
              aria-pressed={direct ? undefined : chosen}
              // NOTE: with a report closed meanwhile, only the open outcome answers, and closing it drops what was typed.
              disabled={blocked || busy || (closedMeanwhile && !chosen)}
              loading={busy && direct && pending === choice.value}
              onClick={() => {
                if (losesReply(choice.value)) {
                  setAsking({ value: choice.value, seen: status });
                  return;
                }
                choose(choice.value, status);
              }}
            >
              {choice.icon}
              {choice.label}
            </Button>
          );
        })}
      </div>
      {form !== null && (
        <p className="text-text-secondary text-sm">
          {choices.find((choice) => choice.value === form)?.effect}
        </p>
      )}
      {form === "duplicate" ? (
        <OriginalPicker
          reportId={report.id}
          value={original}
          onChange={setOriginal}
          disabled={busy}
        />
      ) : form !== null ? (
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
          <FormField
            label={t(
              "adminBugReports.releaseNoteLabel",
              "Reply to the reporter (optional)",
            )}
          >
            <Textarea
              rows={3}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </FormField>
        </fieldset>
      ) : null}
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      {form !== null && (
        <div className="flex justify-end">
          <Button
            onClick={() => {
              setPending(form);
              save();
            }}
            loading={busy && pending === form}
            disabled={
              blocked ||
              closedMeanwhile ||
              (form === "duplicate" && original === null)
            }
          >
            <Save aria-hidden="true" />
            {t("adminBugReports.outcome.save", "Save outcome")}
          </Button>
        </div>
      )}
      <DiscardDialog
        open={asking !== null}
        onKeep={() => setAsking(null)}
        onDiscard={() => {
          if (asking === null) return;
          setAsking(null);
          choose(asking.value, asking.seen);
        }}
      />
    </section>
  );
}

// NOTE: fazer-ai/projects#1103, the original of a duplicate, chosen from the other reports instead of typed by number:
// searched by number or by the description's text, a page at a time. The server leaves out this
// report and the reports that follow it, which the save would refuse as a cycle.
const ORIGINAL_PAGE_SIZE = 8;

function OriginalPicker({
  reportId,
  value,
  onChange,
  disabled,
}: {
  reportId: string;
  value: string | null;
  onChange: (id: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const load = async (q: string, page: number) => {
    const { data } = await settled(
      api.api.admin["bug-reports"].get({
        query: {
          candidatesFor: reportId,
          ...(q ? { q } : {}),
          page,
          pageSize: ORIGINAL_PAGE_SIZE,
        },
      }),
    );
    if (!data || !("reports" in data)) return null;
    return {
      items: data.reports,
      total: data.total,
      page: data.page,
      pageSize: data.pageSize,
      totalPages: data.totalPages,
    };
  };
  return (
    <PagedSearchPicker<AdminReport>
      label={t("adminBugReports.outcome.originalLabel", "Original report")}
      searchLabel={t(
        "adminBugReports.outcome.originalSearch",
        "Search by number or text",
      )}
      emptyTitle={t(
        "adminBugReports.outcome.originalNone",
        "No report matches",
      )}
      noun={(count) => t("adminBugReports.noun", "reports", { count })}
      load={load}
      itemKey={(item) => item.id}
      value={value}
      onChange={onChange}
      disabled={disabled}
      renderItem={(item) => (
        <span className="flex min-w-0 flex-col gap-1">
          <span className="text-text-primary line-clamp-2 break-words">
            <span className="text-text-muted tabular-nums">{`#${item.id}`}</span>
            {` · ${item.description}`}
          </span>
          <span className="flex items-center gap-2">
            <BugReportStatusBadge status={item.server.status} />
          </span>
        </span>
      )}
    />
  );
}

// NOTE: each attempt to hand this report to a destination (#508): email and webhook on arrival, the
// tracker issue when an admin created one. An email destination's counts come as numbers and are
// worded here (#524).
function Deliveries({
  deliveries,
  failed,
  onRetry,
}: {
  deliveries: Delivery[] | null;
  failed: number | null;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  // NOTE: a failed read is not "sent nowhere": it shows with a retry.
  if (failed !== null && !deliveries) {
    return (
      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-text-primary">
          {t("adminBugReports.deliveries", "Sent to")}
        </h3>
        <DataBoundary
          bare
          loading={false}
          error
          errorStatus={failed || null}
          errorLabel={t(
            "adminBugReports.deliveriesFailed",
            "Could not load where this report was sent.",
          )}
          onRetry={onRetry}
        >
          {null}
        </DataBoundary>
      </section>
    );
  }
  if (!deliveries || deliveries.length === 0) return null;
  const describe = (d: Delivery) => {
    // NOTE: loose on purpose: an instance still on the previous version (rolling deploy) answers
    // without the counts at all, and its English detail is then all there is.
    if (d.sentCount == null || d.totalCount == null) return d.detail;
    if (d.sentCount === d.totalCount) {
      return t(
        "adminBugReports.deliveryEmailSent",
        "emailed to {{count}} addresses",
        {
          count: d.sentCount,
        },
      );
    }
    return t(
      "adminBugReports.deliveryEmailPartial",
      "emailed to {{sent}} of {{total}} addresses, failed: {{detail}}",
      { sent: d.sentCount, total: d.totalCount, detail: d.detail },
    );
  };
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold text-text-primary">
        {t("adminBugReports.deliveries", "Sent to")}
      </h3>
      <ul className="flex flex-col gap-1 text-sm">
        {deliveries.map((d) => (
          <li key={d.id} className="flex flex-wrap items-baseline gap-2">
            <span
              className={cn("text-xs font-medium", {
                "text-success": d.ok,
                "text-error": !d.ok,
              })}
            >
              {d.ok
                ? t("adminBugReports.deliveryOk", "ok")
                : t("adminBugReports.deliveryFailed", "failed")}
            </span>
            <span className="text-text-primary">{d.destination.name}</span>
            <span className="min-w-0 text-xs break-all text-text-muted">
              {describe(d)} · <EventTime at={d.createdAt} />
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

type TrackerDestination = NonNullable<
  Awaited<
    ReturnType<(typeof api.api.admin)["bug-report-destinations"]["get"]>
  >["data"]
>["destinations"][number];

const TITLE_MAX = 80;

// NOTE: the only way a report reaches a tracker (#508). The form starts from the description for
// the admin to rewrite; nothing else from the report (context, images, the reporter) goes, the
// repository's visibility is read from the tracker and shown, and the issue is created only after
// the admin confirms they reviewed the text.
function TrackerIssue({
  report,
  blocked,
  onDraft,
  onStart,
  onDone,
  onCreated,
  attemptPending,
}: {
  report: AdminReport;
  blocked: boolean;
  onDraft: (dirty: boolean) => void;
  onStart: () => number;
  onDone: (opening: number) => void;
  onCreated: (issueUrl: string, opening: number) => void;
  attemptPending: boolean;
}) {
  const { t } = useTranslation();
  const [trackers, setTrackers] = useState<TrackerDestination[]>([]);
  // NOTE: a failed read of the destinations is not "no tracker": it shows with a retry instead of
  // hiding issue creation (null is no failure, a number the status, 0 a network failure).
  const [loadFailed, setLoadFailed] = useState<number | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [destinationId, setDestinationId] = useState("");
  const [repoPublic, setRepoPublic] = useState<boolean | null>(null);
  const [revision, setRevision] = useState<string | null>(null);
  // NOTE: the repository the tracker answered for, shown so the admin sees where the issue goes even
  // when the destination changed since the list was read.
  const [checkedRepo, setCheckedRepo] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const currentReport = useRef(report.id);
  currentReport.current = report.id;

  useEffect(() => {
    // NOTE: the attempt number is what re-runs this on Retry.
    void loadAttempt;
    let cancelled = false;
    void (async () => {
      const { data, error: failure } = await settled(
        api.api.admin["bug-report-destinations"].get(),
      );
      if (cancelled) return;
      if (!data || !("destinations" in data)) {
        setLoadFailed(failure?.status ?? 0);
        return;
      }
      setLoadFailed(null);
      const list = data.destinations.filter(
        (d) => d.kind === "tracker" && d.enabled,
      );
      setTrackers(list);
      setDestinationId(list[0]?.id ?? "");
    })();
    return () => {
      cancelled = true;
    };
  }, [loadAttempt]);

  // NOTE: the form starts over for each report, from its description.
  const initialTitle =
    report.description.split("\n")[0]?.slice(0, TITLE_MAX) ?? "";
  const [formFor, setFormFor] = useState<string | null>(null);
  if (formFor !== report.id) {
    setFormFor(report.id);
    setOpen(false);
    setTitle(initialTitle);
    setBody(report.description);
    setReviewed(false);
    setError(null);
  }
  // NOTE: issue text being rewritten counts as unsaved in the report modal (docs/unsaved-changes.md,
  // pattern B), so closing the modal asks first.
  // NOTE: hidden by Cancel, the rewritten text is kept, and still guarded.
  const draft = title !== initialTitle || body !== report.description;
  useUnsavedChanges(draft);
  const onDraftRef = useRef(onDraft);
  onDraftRef.current = onDraft;
  useEffect(() => {
    onDraftRef.current(draft);
  }, [draft]);
  useEffect(() => () => onDraftRef.current(false), []);

  // NOTE: Retry on a visibility check that failed reads it again.
  const [checkAttempt, setCheckAttempt] = useState(0);
  const [checkFailed, setCheckFailed] = useState(false);
  useEffect(() => {
    if (!open || !destinationId) return;
    void checkAttempt;
    let cancelled = false;
    setCheckFailed(false);
    // NOTE: the confirmation is for the repository on screen; another tracker, or the same one read
    // again, asks for it anew.
    setReviewed(false);
    setRepoPublic(null);
    setRevision(null);
    setCheckedRepo(null);
    void (async () => {
      const { data, error: failure } = await settled(
        api.api.admin["bug-report-destinations"]({
          id: destinationId,
        }).tracker.get(),
      );
      if (cancelled) return;
      if (data && "public" in data) {
        setRepoPublic(data.public);
        setRevision(data.revision);
        setCheckedRepo(data.repo);
      } else {
        // NOTE: an unreachable tracker or a refused token shows here, before the admin writes; a
        // failure that never reached the API (no `{ error }` body) gets its own line.
        const value = failure?.value as { error?: string } | undefined;
        setError(
          value?.error ??
            t(
              "adminBugReports.trackerCheckFailed",
              "Could not check the tracker repository.",
            ),
        );
        setCheckFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, destinationId, checkAttempt, t]);

  if (loadFailed !== null && !report.admin.issueUrl) {
    return (
      <section className="flex flex-col gap-3 border-t border-border pt-4">
        <h3 className="text-sm font-semibold text-text-primary">
          {t("adminBugReports.issueTitle", "Create an issue")}
        </h3>
        <DataBoundary
          bare
          loading={false}
          error
          errorStatus={loadFailed || null}
          errorLabel={t(
            "adminBugReports.trackersFailed",
            "Could not load the trackers.",
          )}
          onRetry={() => setLoadAttempt((n) => n + 1)}
        >
          {null}
        </DataBoundary>
      </section>
    );
  }
  if (trackers.length === 0) return null;
  if (report.admin.issueUrl && !open) return null;

  const create = async () => {
    // NOTE: the modal can be closed and opened on another report while this runs; the answer then
    // reaches only the parent (which updates the list), never this form, now showing that report.
    const startedFor = report.id;
    const stillHere = () => currentReport.current === startedFor;
    setBusy(true);
    const opening = onStart();
    setError(null);
    try {
      const { data, error: failure } = await settled(
        api.api.admin["bug-reports"]({
          id: report.id,
        }).issue.post({
          destinationId,
          title,
          body,
          confirmReviewed: reviewed,
          revision: revision ?? "",
        }),
      );
      if (!data || !("issueUrl" in data)) {
        if (!stillHere()) return;
        // NOTE: 409 is one of two things. Another admin or an MCP client already created this
        // report's issue: the report read again carries its link, which is shown in place of the form.
        // Otherwise the destination changed since its repository was read: read it again, which asks
        // for the confirmation anew, and keep the text written.
        if (failure?.status === 409) {
          const fresh = await settled(
            api.api.admin["bug-reports"]({
              id: report.id,
            }).get(),
          );
          if (!stillHere()) return;
          const existing =
            fresh.data && "report" in fresh.data
              ? fresh.data.report.admin.issueUrl
              : null;
          if (existing) {
            setOpen(false);
            onCreated(existing, opening);
            return;
          }
          setCheckAttempt((n) => n + 1);
          setError(
            t(
              "adminBugReports.issueStale",
              "This tracker changed since its repository was checked. Check where the issue goes and confirm again.",
            ),
          );
          return;
        }
        const value = failure?.value as { error?: string } | undefined;
        setError(
          value?.error ??
            t("adminBugReports.issueFailed", "Could not create the issue."),
        );
        return;
      }
      if (!stillHere()) {
        onCreated(data.issueUrl, opening);
        return;
      }
      // NOTE: created, so the text is no longer unsaved.
      setTitle(initialTitle);
      setBody(report.description);
      setOpen(false);
      onCreated(data.issueUrl, opening);
    } finally {
      if (stillHere()) setBusy(false);
      onDone(opening);
    }
  };

  return (
    <section className="flex flex-col gap-3 border-t border-border pt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-text-primary">
          {t("adminBugReports.issueTitle", "Create an issue")}
        </h3>
        {!open && (
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
            {t("adminBugReports.issueStart", "Write the issue")}
          </Button>
        )}
      </div>
      {attemptPending && (
        <p role="status" className="text-sm text-warning">
          {t(
            "adminBugReports.issueUnknown",
            "An earlier issue creation got no answer from the tracker, which may have created it. Creating the issue looks it up on the tracker first and links it without posting again, and if it is not there, the issue is posted once.",
          )}
        </p>
      )}
      {open && (
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
          <p className="text-xs text-text-muted">
            {t(
              "adminBugReports.issueHelp",
              "Only the title and body below go to the tracker: no context, no images, no reporter. Rewrite them for whoever reads the repository and take out anything personal.",
            )}
          </p>
          {trackers.length > 1 && (
            <FormField label={t("adminBugReports.issueTracker", "Tracker")}>
              <Select
                value={destinationId}
                onChange={(e) => setDestinationId(e.target.value)}
              >
                {trackers.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </Select>
            </FormField>
          )}
          {checkedRepo && (
            <p className="text-sm text-text-primary">
              {t("adminBugReports.issueRepo", "Repository: {{repo}}", {
                repo: checkedRepo,
              })}
            </p>
          )}
          {repoPublic === true && (
            <p role="alert" className="text-sm font-medium text-warning">
              {t(
                "adminBugReports.issuePublic",
                "This repository is public: anyone can read the issue.",
              )}
            </p>
          )}
          {repoPublic === false && (
            <p className="text-xs text-text-muted">
              {t("adminBugReports.issuePrivate", "This repository is private.")}
            </p>
          )}
          <FormField
            label={t("adminBugReports.issueTitleField", "Title")}
            required
          >
            {/* NOTE: Codex r1 on #1015. The confirmation is about the text as it stands: any edit of
                the title or the body asks for it again. */}
            <Input
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setReviewed(false);
              }}
            />
          </FormField>
          <FormField label={t("adminBugReports.issueBody", "Body")}>
            <Textarea
              rows={6}
              value={body}
              onChange={(e) => {
                setBody(e.target.value);
                setReviewed(false);
              }}
            />
          </FormField>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={reviewed}
              onChange={(e) => setReviewed(e.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-accent-solid"
            />
            <span className="text-text-primary">
              {t(
                "adminBugReports.issueReviewed",
                "I reviewed this text and it carries no personal data of the reporter.",
              )}
            </span>
          </label>
          {error && (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-sm text-error">
                {error}
              </p>
              {checkFailed && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setError(null);
                    setCheckAttempt((n) => n + 1);
                  }}
                >
                  {t("common.retry", "Retry")}
                </Button>
              )}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setOpen(false)}>
              {t("common.cancel", "Cancel")}
            </Button>
            <Button
              onClick={() => void create()}
              // NOTE: not before the tracker said whether the repository is public: the admin sees
              // who will read the issue before creating it.
              disabled={
                !reviewed ||
                !title.trim() ||
                !destinationId ||
                repoPublic === null ||
                blocked
              }
              loading={busy}
            >
              {t("adminBugReports.issueCreate", "Create issue")}
            </Button>
          </div>
        </fieldset>
      )}
    </section>
  );
}
