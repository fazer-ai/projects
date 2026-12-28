import { Bug, MessageSquare, Paperclip, Trash2 } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Navigate, useLocation, useSearchParams } from "react-router";
import {
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  EmptyState,
  Modal,
  type ModalController,
  useModal,
  useModalController,
  useOnModalOpen,
  useToast,
} from "@/client/components";
import {
  BugReportConversation,
  type BugReportMessage,
  mergeMessages,
  type ReplyImage,
} from "@/client/components/BugReportConversation";
import {
  BugReportDetails,
  BugReportStatusBadge,
  type BugReportView,
  withActivity,
} from "@/client/components/BugReportDetails";
import { useAuth } from "@/client/contexts/AuthContext";
import { useOptionalBugReport } from "@/client/contexts/BugReportContext";
import { api } from "@/client/lib/api";
import { refreshMyBugReportUpdates } from "@/client/lib/myBugReportUpdates";
import { settled } from "@/client/lib/settled";
import { hasUnsavedWork } from "@/client/lib/unsavedGuard";
import {
  cn,
  formatDateTime,
  formatRelativeTime,
  loadErrorMessage,
} from "@/client/lib/utils";

// NOTE: the reporter's own reports (#506, #524, docs/bug-reports.md): each with its status, the
// conversation with the team (a reply the reporter has not opened is marked), everything that was
// sent, and a delete that erases it for good (LGPD), conversation included. Triage notes never show here.

function withoutDeleted(list: BugReportView[], deleted: ReadonlySet<string>) {
  return list.filter((r) => !deleted.has(r.id));
}

// NOTE: #686. The list is newest first by id and
// pages by cursor (`before` the last id on screen). A reread brings the first page again; the reports
// below it that "Show older" already opened stay under it when that page reaches down to the reports
// on screen (it holds one of them, or it is the whole list), and the end of the list keeps what the
// page that reached it said about more below. A first page that does not reach them (a whole page of
// reports sent elsewhere above) replaces the list, since keeping them would hide the ones between.
interface ReportList {
  reports: BugReportView[];
  hasMore: boolean;
}

// NOTE: the boundary is the page the server returned, before the reports deleted here are taken out:
// a delete that finished while the reread was on its way must not move it up and keep a report the
// page says is gone (Codex r4 on #687).
function mergeFirstPage(
  { reports: current, hasMore: currentHasMore }: ReportList,
  page: BugReportView[],
  firstHasMore: boolean,
  deleted: ReadonlySet<string>,
): ReportList {
  const first = withoutDeleted(page, deleted);
  const lowest = page.at(-1);
  if (!firstHasMore || !lowest)
    return { reports: first, hasMore: firstHasMore };
  // NOTE: rows of another account (a sign-in as someone else in another tab, docs/bug-reports.md)
  // never stay: ids are global, so overlapping ranges would read as the same list (Codex r1 on #687).
  const owner = lowest.server.reporter.id;
  if (current.some((r) => r.server.reporter.id !== owner)) {
    return { reports: first, hasMore: firstHasMore };
  }
  const floor = BigInt(lowest.id);
  const reaches = current.some((r) => BigInt(r.id) >= floor);
  const below = current.filter((r) => BigInt(r.id) < floor);
  if (!reaches || below.length === 0) {
    return { reports: first, hasMore: firstHasMore };
  }
  return { reports: [...first, ...below], hasMore: currentHasMore };
}

// NOTE: Codex r3 on #1015. The history is the signed-in person's in the page's organization: when
// either changes under the mounted page (another tab signed in as someone else, and the session's
// reread landed here), the page starts over, its rows, its open report and its reads in flight
// dropped with it, and the new person gets a fresh first page.
export function SettingsBugReportsPage() {
  const { user, organization } = useAuth();
  return (
    <SettingsBugReportsHistory
      key={`${user?.id ?? ""}:${organization?.id ?? ""}`}
    />
  );
}

function SettingsBugReportsHistory() {
  const { t, i18n } = useTranslation();
  const { bugReportsEnabled } = useAuth();
  const bugReport = useOptionalBugReport();
  const { showToast } = useToast();
  // NOTE: the rows and whether more lie below them, one state, changed only by functional updates:
  // a delete, a row update from the detail, a reread and a "Show older" that land in one batch each
  // apply to what the others left (Codex r1 on #687).
  const [list, setList] = useState<ReportList>({ reports: [], hasMore: false });
  const { reports, hasMore } = list;
  const setReports = useCallback(
    (next: (current: BugReportView[]) => BugReportView[]) =>
      setList((current) => ({ ...current, reports: next(current.reports) })),
    [],
  );
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  // NOTE: the cursor of the "Show older" on its way. The button is busy only while the list still
  // ends at it: a reread that moved the end lets the new cursor load at once, and the old request
  // neither frees the button nor reports a failure for a page no longer wanted (Codex r4 on #687).
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const detail = useModalController<BugReportView>();
  const openReport = useRef<string | null>(null);
  openReport.current = detail.isOpen ? (detail.payload?.id ?? null) : null;
  const confirm = useModalController<ConfirmPayload>();
  // NOTE: counts the reports opened from the list; a ?report= link whose answer lands after one never
  // opens over it.
  const listOpens = useRef(0);
  const arrived = useRef<BugReportMessage[]>([]);
  // NOTE: one per reload of the first page; a response from an earlier reload (or a "show older"
  // started before it) is dropped, so a slow first GET never overwrites the list with the report
  // just sent missing from it.
  const generation = useRef(0);
  // NOTE: ids deleted on this page; a list response that was already on its way when a delete
  // finished never brings that report back.
  const deleted = useRef(new Set<string>());
  const latest = useRef(list);
  latest.current = list;

  const load = useCallback(async () => {
    // NOTE: a reread that fails while reports are on screen leaves them there, under a line that
    // offers the retry (the report just sent may be missing, and "Show older" only reads below). The
    // failure stands until a read succeeds, so a list emptied by a delete meanwhile turns into the
    // error, not into "nothing reported" (Codex r2 on #687).
    const failWith = (status: number | null) => {
      setFailed(true);
      setErrorStatus(status);
    };
    const mine = ++generation.current;
    setLoading(true);
    try {
      const { data, error } = await api.api.v1["bug-reports"].get();
      if (mine !== generation.current) return;
      if (error || !data) {
        failWith(error?.status ?? null);
        return;
      }
      setFailed(false);
      const page = data.reports.map(withActivity);
      setList((current) =>
        mergeFirstPage(current, page, data.hasMore, deleted.current),
      );
    } catch {
      if (mine === generation.current) failWith(null);
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, []);

  // NOTE: the page below the last report on screen. A reread that lands meanwhile keeps that report
  // as the end of the list (see `mergeFirstPage`), so the page still continues it and goes at the end;
  // if the end moved (a first page that replaced the list, a delete), it continues nothing and is left
  // out, and the button asks again below the new end.
  const loadOlder = async () => {
    const last = latest.current.reports.at(-1);
    if (!last) return;
    setOlderCursor(last.id);
    // NOTE: the list still ends at the cursor and a reread has not found the end meanwhile (Codex r1
    // and r5 on #687). A page that is no longer wanted is dropped whatever it holds: when a reread
    // already brought the new account's first page, this one must not clear it.
    const stillWanted = () =>
      latest.current.reports.at(-1)?.id === last.id && latest.current.hasMore;
    try {
      const { data } = await settled(
        api.api.v1["bug-reports"].get({
          query: { before: last.id },
        }),
      );
      if (!stillWanted()) return;
      if (!data) {
        showToast(
          t("myBugReports.olderFailed", "Could not load older reports."),
          "error",
        );
        return;
      }
      // NOTE: a page of another account (a sign-in as someone else in another tab) continues nothing:
      // it is not appended, and the first page is read again, which `mergeFirstPage` lets replace the
      // list. The rest of a session that changes under the tab is the app's, not this page's (#688).
      if (
        data.reports.some(
          (r) => r.server.reporter.id !== last.server.reporter.id,
        )
      ) {
        void load();
        return;
      }
      const older = withoutDeleted(
        data.reports.map(withActivity),
        deleted.current,
      );
      // NOTE: every id of the page is below `last`, and so below every report on screen while the
      // list still ends at it: nothing it brings is already there. A list that no longer ends at it,
      // or that a reread since found has nothing below (Codex r1 on #687), takes nothing from it.
      setList((current) =>
        current.reports.at(-1)?.id === last.id && current.hasMore
          ? { reports: [...current.reports, ...older], hasMore: data.hasMore }
          : current,
      );
    } finally {
      setOlderCursor((cursor) => (cursor === last.id ? null : cursor));
    }
  };

  // NOTE: a report sent from the panel while this tab is open shows up without a reload.
  const sentCount = bugReport?.sentCount ?? 0;
  useEffect(() => {
    if (bugReportsEnabled && sentCount >= 0) void load();
  }, [load, bugReportsEnabled, sentCount]);

  // NOTE: the link the reply and "fixed" emails carry (?report=<id>) opens that report; the parameter
  // is then dropped from the address. A report that is gone (deleted, another account's) says so. A
  // failure that may pass (network, 5xx, 429) keeps the parameter and offers a retry, and a report the
  // person opened from the list meanwhile is never replaced by the late answer (docs/modals.md).
  const [searchParams, setSearchParams] = useSearchParams();
  const linked = searchParams.get("report");
  // NOTE: #1378. One per navigation: a notice may lead to the address a failed link left in place.
  const { key: visit } = useLocation();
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
        api.api.v1["bug-reports"]({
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
        // NOTE: #1378. Another report starts the open modal over, which drops the reply being written:
        // with one unsent the report on screen stays. Asked now, not on the click, so what was typed
        // while the link loaded counts too.
        const over = openReport.current;
        if (over && over !== data.report.id && hasUnsavedWork()) return;
        // NOTE: #1378. The conversation goes along: over the same report already open it is what the
        // notice announced, shown even when the read that follows fails.
        arrived.current = data.messages ?? [];
        detail.open(withActivity(data.report));
        return;
      }
      if (error?.status === 404) {
        setLinkFailed(null);
        dropLink();
        showToast(
          t("myBugReports.linkGone", "That report is not available."),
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
          t("myBugReports.linkFailed", "Could not open report #{{id}}.", {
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

  if (!bugReportsEnabled) return <Navigate to="/settings/profile" replace />;

  // NOTE: what the modal learned (read, replied) reaches the row behind it.
  const onChange = (update: RowUpdate) =>
    setReports((current) =>
      current.map((r) =>
        r.id !== update.id
          ? r
          : typeof update.next === "function"
            ? update.next(r)
            : update.next,
      ),
    );

  const askDelete = (report: BugReportView) =>
    confirm.open({
      title: t("myBugReports.deleteTitle", "Delete this report?"),
      message: t(
        "myBugReports.deleteMessage",
        "The report and its images are erased for good, for you and for the team.",
      ),
      confirmLabel: t("myBugReports.delete", "Delete report"),
      danger: true,
      onConfirm: async () => {
        const { error } = await settled(
          api.api.v1["bug-reports"]({
            id: report.id,
          }).delete(),
        );
        if (error) {
          showToast(
            t("myBugReports.deleteFailed", "Could not delete the report."),
            "error",
          );
          throw new Error("delete failed");
        }
        // NOTE: a deleted report takes its unseen update with it.
        void refreshMyBugReportUpdates();
        // NOTE: from the list as it is now, not as it was when the dialog opened: a "show older" that
        // answered meanwhile keeps its reports. Deleting a report only takes its row out: "show older"
        // still asks below the new last row, and a delete skips nothing. Only when no report is left on
        // screen is there no cursor, so the first page is fetched again and older reports never hide
        // behind an empty list.
        const remaining = latest.current.reports.filter(
          (r) => r.id !== report.id,
        );
        deleted.current.add(report.id);
        setReports((current) => current.filter((r) => r.id !== report.id));
        if (remaining.length === 0 && latest.current.hasMore) void load();
        detail.close();
        showToast(t("myBugReports.deleted", "Report deleted."), "success");
      },
    });

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-text-primary">
            {t("myBugReports.title", "Reported problems")}
          </h2>
          <p className="text-sm text-text-muted">
            {t(
              "myBugReports.subtitle",
              "What you reported, the team's replies and everything that was sent. You can delete any of them.",
            )}
          </p>
        </div>
        {bugReport?.enabled && (
          <Button variant="secondary" onClick={() => bugReport.openReport()}>
            <Bug aria-hidden="true" />
            {t("bugReports.menuItem", "Report a problem")}
          </Button>
        )}
      </div>

      {linkFailed && (
        <Card
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <p className="text-sm text-error">
            {t("myBugReports.linkFailed", "Could not open report #{{id}}.", {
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

      {failed && reports.length > 0 && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-bg-secondary p-5"
        >
          <p className="text-sm text-error">
            {loadErrorMessage(t, errorStatus)}
          </p>
          <Button
            variant="secondary"
            size="sm"
            loading={loading}
            onClick={() => void load()}
          >
            {t("common.retry", "Retry")}
          </Button>
        </div>
      )}

      <DataBoundary
        loading={loading && reports.length === 0}
        error={failed && reports.length === 0}
        errorStatus={errorStatus}
        onRetry={() => void load()}
        isEmpty={!loading && reports.length === 0}
        empty={
          <EmptyState
            icon={Bug}
            title={t("myBugReports.empty", "You have not reported anything")}
            description={t(
              "myBugReports.emptyHint",
              "Use “Report a problem” in the user menu when something goes wrong.",
            )}
          />
        }
      >
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-bg-primary">
          {reports.map((report) => (
            <li key={report.id}>
              <button
                type="button"
                onClick={() => {
                  listOpens.current += 1;
                  detail.open(report);
                }}
                className="flex w-full items-start gap-3 px-3 py-2 text-left hover:bg-bg-hover"
              >
                <span
                  className={cn("mt-1.5 size-2 shrink-0 rounded-full", {
                    "bg-accent-solid": unseen(report),
                    "bg-transparent": !unseen(report),
                  })}
                  aria-hidden="true"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <BugReportStatusBadge status={report.server.status} />
                    {report.activity.newReply ? (
                      <span className="text-xs font-medium text-accent">
                        {t("myBugReports.newReply", "New reply")}
                      </span>
                    ) : (
                      unseen(report) && (
                        <span className="text-xs font-medium text-accent">
                          {t("myBugReports.updated", "Updated")}
                        </span>
                      )
                    )}
                    <span className="ml-auto inline-flex items-center gap-3 text-xs text-text-muted">
                      {report.attachments.length > 0 && (
                        <span className="inline-flex items-center gap-0.5">
                          <Paperclip className="size-3" aria-hidden="true" />
                          <span className="sr-only">
                            {t("adminBugReports.row.images", "Images:")}
                          </span>
                          {report.attachments.length}
                        </span>
                      )}
                      {report.activity.messages > 0 && (
                        <span className="inline-flex items-center gap-0.5">
                          <MessageSquare
                            className="size-3"
                            aria-hidden="true"
                          />
                          <span className="sr-only">
                            {t("adminBugReports.row.messages", "Replies:")}
                          </span>
                          {report.activity.messages}
                        </span>
                      )}
                      <time dateTime={report.activity.lastActivityAt}>
                        <span className="sr-only">
                          {t("myBugReports.lastActivity", "Last activity:")}{" "}
                          {formatDateTime(
                            report.activity.lastActivityAt,
                            i18n.language,
                          )}
                        </span>
                        <span aria-hidden="true">
                          {formatRelativeTime(
                            report.activity.lastActivityAt,
                            i18n.language,
                          )}
                        </span>
                      </time>
                    </span>
                  </div>
                  <p className="line-clamp-2 text-sm break-words text-text-primary">
                    {report.description}
                  </p>
                </div>
              </button>
            </li>
          ))}
        </ul>
        {hasMore && (
          <Button
            variant="secondary"
            className="self-center"
            loading={olderCursor !== null && olderCursor === reports.at(-1)?.id}
            onClick={() => void loadOlder()}
          >
            {t("myBugReports.older", "Show older reports")}
          </Button>
        )}
      </DataBoundary>

      <MyReportModal
        modal={detail}
        onDelete={askDelete}
        onChange={onChange}
        arrived={arrived}
      />
      <ConfirmDialog modal={confirm} />
    </div>
  );
}

function MyReportModal({
  modal,
  onDelete,
  onChange,
  arrived,
}: {
  modal: ModalController<BugReportView>;
  onDelete: (report: BugReportView) => void;
  onChange: (update: RowUpdate) => void;
  arrived: { readonly current: BugReportMessage[] };
}) {
  const { t } = useTranslation();
  return (
    <Modal
      modal={modal}
      size="lg"
      title={t("myBugReports.detailTitle", "Report #{{id}}", {
        id: modal.payload?.id ?? "",
      })}
      description={t(
        "myBugReports.detailDescription",
        "Its status, your conversation with the team, and everything that was sent.",
      )}
      footer={<DeleteFooter onDelete={onDelete} />}
    >
      <MyReportBody onChange={onChange} arrived={arrived} />
    </Modal>
  );
}

// NOTE: something this person has not seen on the report: a reply of the team or a status move
// (`updated`, #524). An instance still on the previous version answers only `newReply`.
// NOTE: a row's new value, or a function of the row as it is in the list when the update lands, for an
// answer that may be older than what the list has read since.
type RowUpdate = {
  id: string;
  next: BugReportView | ((row: BugReportView) => BugReportView);
};

// NOTE: whether `a` has seen something of the report `b` has not. `lastActivityAt` alone cannot tell:
// it includes the creation time, stamped by the application, whose clock may run ahead and leave two
// revisions with the same value. The update time (database clock) and the message count can.
function newerThan(a: BugReportView, b: BugReportView): boolean {
  const update = (r: BugReportView) =>
    r.activity.lastUpdateAt ? Date.parse(r.activity.lastUpdateAt) : 0;
  return (
    update(a) > update(b) ||
    a.activity.messages > b.activity.messages ||
    a.activity.lastActivityAt > b.activity.lastActivityAt
  );
}

// NOTE: the list may have read the report again while the modal's answer was in flight (opened from
// `?report=`, the first list read and the detail read overlap); a row newer than the answer keeps its
// data. Its marker still goes when the answer says read and the row's update is one the read covers
// (`readUpTo`, a database-clock time), as the server's read does; a row whose update time is unknown
// (an instance still on the previous version) keeps it, since coverage cannot be shown.
function ontoRow(value: BugReportView, readUpTo: string | null | undefined) {
  return (row: BugReportView) => {
    if (!newerThan(row, value)) {
      // NOTE: the same revision read before and after another tab acknowledged it: a read mark only
      // moves forward, so an answer still marked unread does not bring back a marker the row lost.
      return !newerThan(value, row) && !unseen(row) ? seenReport(value) : value;
    }
    const update = row.activity.lastUpdateAt;
    const covered =
      !unseen(value) &&
      !!update &&
      !!readUpTo &&
      Date.parse(update) <= Date.parse(readUpTo);
    return covered ? seenReport(row) : row;
  };
}

function unseen(report: BugReportView): boolean {
  return report.activity.updated ?? report.activity.newReply;
}

function seenReport(report: BugReportView): BugReportView {
  return {
    ...report,
    activity: { ...report.activity, newReply: false, updated: false },
  };
}

function loadedUpTo(loaded: {
  report: BugReportView;
  messages: BugReportMessage[];
}): string | undefined {
  // NOTE: only database-clock times: `lastActivityAt` also holds the report's creation, stamped by
  // the application, whose clock may run ahead and would acknowledge past what was loaded.
  const times = [
    loaded.messages.at(-1)?.createdAt,
    loaded.report.activity.lastUpdateAt,
  ].filter((value): value is string => Boolean(value));
  return times.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

function MyReportBody({
  onChange,
  arrived,
}: {
  onChange: (update: RowUpdate) => void;
  arrived: { readonly current: BugReportMessage[] };
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const modal = useModal<BugReportView>();
  const { payload } = modal;
  const [messages, setMessages] = useState<BugReportMessage[] | null>(null);
  const [failed, setFailed] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState<BugReportView | null>(null);
  // NOTE: one per opening (docs/modals.md): an answer for a report this modal no longer shows is
  // dropped.
  const opening = useRef(0);

  // NOTE: state, not only the ref, so reopening the same report runs the read again.
  const [openings, setOpenings] = useState(0);
  const ackFailures = useRef(0);
  const openedWith = useRef<BugReportView | null>(null);
  useOnModalOpen(modal, () => {
    opening.current += 1;
    ackFailures.current = 0;
    setOpenings((n) => n + 1);
    setMessages(null);
    setFailed(null);
    setShown(modal.payload ?? null);
    openedWith.current = modal.payload ?? null;
    // NOTE: closing ends the opening too, so a conversation that answers during the exit animation is
    // never acknowledged as read: nobody saw it.
    return () => {
      opening.current += 1;
      openedWith.current = null;
    };
  });

  const reportId = payload?.id ?? null;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const latestShown = useRef<BugReportView | null>(null);
  latestShown.current = shown;
  const latestMessages = useRef<BugReportMessage[] | null>(null);
  latestMessages.current = messages;
  // NOTE: #1374. A notice clicked with a report on screen opens its link over the open modal, which is
  // no new opening for `useOnModalOpen`. The same report is read again, under a reply being written;
  // another one starts over, before the screen is painted: the title is already the new one's (#1378).
  useLayoutEffect(() => {
    const before = openedWith.current;
    if (!payload || !before || before === payload) return;
    openedWith.current = payload;
    ackFailures.current = 0;
    if (before.id === payload.id) {
      setMessages((list) => mergeMessages(arrived.current, list));
      setShown((c) =>
        c && newerThan(c, payload)
          ? { ...payload, activity: c.activity }
          : payload,
      );
      setAttempt((n) => n + 1);
      return;
    }
    opening.current += 1;
    setMessages(null);
    setFailed(null);
    setShown(payload);
    setOpenings((n) => n + 1);
  }, [payload, arrived]);
  useEffect(() => {
    // NOTE: once the opening registered, so each opening reads it exactly once.
    if (!reportId || openings === 0) return;
    void attempt;
    const mine = opening.current;
    let cancelled = false;
    void (async () => {
      const { data, error } = await settled(
        api.api.v1["bug-reports"]({ id: reportId }).get(),
      );
      if (cancelled || mine !== opening.current) return;
      if (data && "report" in data) {
        // NOTE: an instance still on the previous version answers without the conversation and the
        // activity (rolling deploy, see withActivity).
        const loaded = {
          report: withActivity(data.report),
          messages: data.messages ?? [],
        };
        setFailed(null);
        setMessages((list) => mergeMessages(loaded.messages, list));
        // NOTE: a reply stored after this read started already moved the report's activity on screen;
        // the older answer does not move it back.
        setShown((c) =>
          c && c.id === loaded.report.id && newerThan(c, loaded.report)
            ? { ...loaded.report, activity: c.activity }
            : loaded.report,
        );
        // NOTE: the row behind the modal follows what was just loaded (a status moved, a reply, read
        // somewhere else), unless it already holds something newer (#534): the answer is compared with
        // the row as it is, never merged into it, so an older status cannot ride on a newer activity.
        // Read already means its marker goes too, or it would say "New reply" for good.
        const before = latestShown.current;
        onChangeRef.current({
          id: loaded.report.id,
          next: ontoRow(
            unseen(loaded.report) ? loaded.report : seenReport(loaded.report),
            loaded.report.activity.lastUpdateAt,
          ),
        });
        if (
          !unseen(loaded.report) &&
          before?.id === reportId &&
          unseen(before)
        ) {
          void refreshMyBugReportUpdates();
        }
        // NOTE: opening it is reading it. Decided on what was just loaded, not on the row the modal
        // opened from, so a reply that arrived after the list was read is acknowledged too.
        // NOTE: up to what the screen loaded (its newest message, or the status move it shows), so a
        // reply or a move that lands after this read stays new.
        const upTo = loadedUpTo(loaded);
        if (!unseen(loaded.report)) {
          // NOTE: fazer-ai/projects#1408. A report already seen can still have a notice the reporter marked
          // unread again, and opening the report reads it. Nothing on this screen waits for the answer.
          if (upTo)
            void settled(
              api.api.v1["bug-reports"]({ id: reportId }).read.post({ upTo }),
            );
        } else {
          const { data: read } = await settled(
            api.api.v1["bug-reports"]({ id: reportId }).read.post(
              upTo ? { upTo } : {},
            ),
          );
          // NOTE: only the flag changes, on the report as it is now: a reply sent while this read
          // was in flight keeps its count and time.
          const seen = seenReport;
          // NOTE: a read that failed (429, 503, network) reads the report again a few seconds later,
          // which tries the acknowledgement again, up to three times per opening.
          if (!read && ackFailures.current < 3) {
            ackFailures.current += 1;
            setTimeout(() => {
              if (mine === opening.current) setAttempt((n) => n + 1);
            }, 3000);
          }
          if (read) {
            void refreshMyBugReportUpdates();
            const now = latestShown.current;
            const acknowledged = seen(
              now?.id === reportId ? now : loaded.report,
            );
            onChangeRef.current({
              id: acknowledged.id,
              next: ontoRow(acknowledged, upTo),
            });
            if (!cancelled && mine === opening.current) {
              setShown((c) => (c && c.id === reportId ? seen(c) : c));
            }
          }
        }
      } else {
        setFailed(error?.status ?? 0);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reportId, attempt, openings]);

  const report = shown ?? payload;
  if (!report) return null;

  const reply = async (
    body: string,
    images: ReplyImage[],
  ): Promise<boolean> => {
    const mine = opening.current;
    const { data, error } = await settled(
      api.api.v1["bug-reports"]({ id: report.id }).messages.post({
        body,
        attachments: images,
      }),
    );
    if (!data || !("message" in data)) {
      const value = error?.value as { error?: string } | undefined;
      showToast(
        value?.error ??
          t("myBugReports.replyFailed", "Could not send the reply."),
        "error",
        "my-bug-report-reply",
      );
      return false;
    }
    const createdAt = data.message.createdAt;
    // NOTE: a read that answered while this POST was in flight may already hold the reply, and its
    // report already counts it.
    const already =
      latestMessages.current?.some((m) => m.id === data.message.id) ?? false;
    const bump = (r: BugReportView): BugReportView =>
      already
        ? r
        : {
            ...r,
            activity: {
              ...r.activity,
              messages: r.activity.messages + 1,
              lastActivityAt: createdAt,
            },
          };
    // NOTE: on the report as it is now, so a read that answered meanwhile is not undone.
    const now = latestShown.current;
    const bumped = bump(now?.id === report.id ? now : report);
    onChange({ id: bumped.id, next: bumped });
    if (mine === opening.current) {
      setShown((c) => (c && c.id === report.id ? bump(c) : c));
      setMessages((list) => mergeMessages([data.message], list));
    }
    showToast(
      t("myBugReports.replySent", "Reply sent to the team."),
      "success",
      "my-bug-report-reply",
    );
    return true;
  };

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-wrap items-center gap-2">
        <BugReportStatusBadge status={report.server.status} />
        <span className="text-sm text-text-secondary">
          {report.server.status === "resolved" &&
          report.activity.resolvedVersion
            ? t("myBugReports.fixedIn", "Fixed in version {{version}}", {
                version: report.activity.resolvedVersion,
              })
            : report.server.status === "awaiting_release"
              ? t(
                  "myBugReports.awaitingRelease",
                  "Fixed. It reaches you with the next version, and you are told then.",
                )
              : null}
        </span>
        {/* NOTE: #1103, the report this one repeats belongs to someone else: only its number and where
            it stands. An older server answers no `duplicateOf`. */}
        {report.activity.duplicateOf && (
          <span
            data-follows
            className="text-text-secondary flex w-full flex-wrap items-center gap-2 text-sm"
          >
            {t("myBugReports.follows", "Follows report #{{id}}:", {
              id: report.activity.duplicateOf.id,
            })}
            <BugReportStatusBadge status={report.activity.duplicateOf.status} />
          </span>
        )}
      </section>
      {failed !== null && messages === null ? (
        <DataBoundary
          bare
          loading={false}
          error
          errorStatus={failed || null}
          errorLabel={t(
            "myBugReports.conversationFailed",
            "Could not load the conversation.",
          )}
          onRetry={() => setAttempt((n) => n + 1)}
        >
          {null}
        </DataBoundary>
      ) : (
        <BugReportConversation
          reportId={report.id}
          key={`conversation-${report.id}-${openings}`}
          messages={messages}
          viewer="reporter"
          composerLabel={t("myBugReports.replyLabel", "Answer the team")}
          composerHelp={t(
            "myBugReports.replyHelp",
            "The team sees your reply on this report.",
          )}
          onSend={reply}
          disabled={messages === null}
        />
      )}
      <div className="border-t border-border pt-4">
        <BugReportDetails report={report} />
      </div>
    </div>
  );
}

function DeleteFooter({
  onDelete,
}: {
  onDelete: (report: BugReportView) => void;
}) {
  const { t } = useTranslation();
  const { payload } = useModal<BugReportView>();
  return (
    <div className="flex justify-end">
      <Button
        variant="danger"
        onClick={() => payload && onDelete(payload)}
        disabled={!payload}
      >
        <Trash2 aria-hidden="true" />
        {t("myBugReports.delete", "Delete report")}
      </Button>
    </div>
  );
}
