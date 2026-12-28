import { useTranslation } from "react-i18next";
import { Badge } from "@/client/components/Badge";
import {
  fixedContextLabel,
  fixedContextValue,
  requestText,
} from "@/client/components/bugReportContextText";
import type { api } from "@/client/lib/api";
import { FIXED_CONTEXT_KEYS } from "@/client/lib/bugReportContext";
import { withOrganizationParam } from "@/client/lib/pageOrganization";
import { formatDateTime } from "@/client/lib/utils";

// NOTE: one stored bug report, everything that was sent (#506, docs/bug-reports.md). Shared by the
// reporter's own list (Settings) and the admin inbox, so both show the same record.

// NOTE: derived from the treaty, never declared by hand (docs/eden-treaty.md): a field the server
// adds or renames reaches every consumer as a type error.
export type BugReportView = NonNullable<
  Awaited<ReturnType<(typeof api.api.v1)["bug-reports"]["get"]>>["data"]
>["reports"][number];

export type BugReportStatus = BugReportView["server"]["status"];

// NOTE: during a rolling deploy a new bundle can be answered by the instance still running the
// previous version, whose reports carry no `activity` (#524). Every report that enters a screen goes
// through here, so such an answer shows the report without its activity instead of crashing the page.
export function withActivity<
  T extends {
    activity: BugReportView["activity"];
    server: { createdAt: string };
  },
>(report: T): T {
  if (report.activity) return report;
  return {
    ...report,
    activity: {
      messages: 0,
      lastActivityAt: report.server.createdAt,
      newReply: false,
      resolvedVersion: null,
      duplicateOf: null,
    },
  };
}

// t('bugReports.status.new', 'New')
// t('bugReports.status.triaged', 'Triaged')
// t('bugReports.status.accepted', 'Accepted')
// t('bugReports.status.duplicate', 'Duplicate')
// t('bugReports.status.not_a_bug', 'Not a bug')
// t('bugReports.status.awaiting_release', 'Fixed, awaiting release')
// t('bugReports.status.resolved', 'Resolved')
export const STATUS_ORDER: BugReportStatus[] = [
  "new",
  "triaged",
  "accepted",
  "duplicate",
  "not_a_bug",
  "awaiting_release",
  "resolved",
];

const STATUS_VARIANT: Record<
  BugReportStatus,
  "primary" | "secondary" | "success" | "warning" | "info" | "error"
> = {
  new: "primary",
  triaged: "info",
  accepted: "warning",
  duplicate: "secondary",
  not_a_bug: "secondary",
  awaiting_release: "info",
  resolved: "success",
};

export function BugReportStatusBadge({ status }: { status: BugReportStatus }) {
  const { t } = useTranslation();
  return (
    <Badge variant={STATUS_VARIANT[status]}>
      {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above STATUS_ORDER */}
      {t(`bugReports.status.${status}`)}
    </Badge>
  );
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

// NOTE: fazer-ai/projects#654. The reporter reads an image of their own report in the organization
// it was filed in, the page's, which an <img> names by `?org=` since it sends no header; the
// instance operator reads any report's from the Admin's own route, in no organization.
export type AttachmentViewer = "reporter" | "admin";

export function attachmentUrl(
  reportId: string,
  attachmentId: string,
  viewer: AttachmentViewer = "reporter",
): string {
  return viewer === "admin"
    ? `/api/admin/bug-reports/${reportId}/attachments/${attachmentId}`
    : withOrganizationParam(
        `/api/v1/bug-reports/${reportId}/attachments/${attachmentId}`,
      );
}

export function organizationOf(server: object): BugReportOrganization | null {
  const organization = (server as { organization?: unknown }).organization;
  if (
    organization &&
    typeof organization === "object" &&
    "id" in organization &&
    "slug" in organization &&
    "name" in organization
  ) {
    return organization as BugReportOrganization;
  }
  return null;
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
      <dt className="shrink-0 text-xs text-text-muted sm:w-36 sm:text-sm">
        {label}
      </dt>
      <dd className="min-w-0 text-sm break-words text-text-primary">{value}</dd>
    </div>
  );
}

const ERROR_ITEM_CLASS = "flex flex-col gap-1 font-mono text-xs";

// NOTE: fazer-ai/projects#654. The organization a report was filed in, which the instance operator
// sees and filters by.
export interface BugReportOrganization {
  id: string;
  slug: string;
  name: string;
}

export function BugReportDetails({
  report,
  viewer = "reporter",
  onFilterOrganization,
}: {
  report: BugReportView;
  viewer?: AttachmentViewer;
  onFilterOrganization?: (organization: BugReportOrganization) => void;
}) {
  const { t, i18n } = useTranslation();
  const { context, server } = report;
  const none = t("bugReports.details.none", "Not sent");
  const recentErrorCount =
    (context.errors?.length ?? 0) +
    (context.requests?.length ?? 0) +
    (context.requestIds?.length ?? 0);

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-text-primary">
          {t("bugReports.details.description", "Description")}
        </h3>
        <p className="text-sm whitespace-pre-wrap text-text-primary">
          {report.description}
        </p>
      </section>

      {report.attachments.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold text-text-primary">
            {t("bugReports.details.images", "Images")}
          </h3>
          <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {report.attachments.map((attachment) => (
              <li key={attachment.id} className="flex flex-col gap-1">
                <a
                  href={attachmentUrl(report.id, attachment.id, viewer)}
                  target="_blank"
                  rel="noreferrer"
                  className="block overflow-hidden rounded-md border border-border"
                >
                  <img
                    src={attachmentUrl(report.id, attachment.id, viewer)}
                    alt={attachment.filename}
                    loading="lazy"
                    decoding="async"
                    className="h-24 w-full object-cover"
                  />
                </a>
                <span className="truncate text-xs text-text-muted">
                  {attachment.filename} · {formatBytes(attachment.size)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-text-primary">
          {t("bugReports.details.context", "Context sent")}
        </h3>
        <dl className="flex flex-col gap-2">
          {FIXED_CONTEXT_KEYS.map((key) => (
            <Row
              key={key}
              label={fixedContextLabel(t, key)}
              value={fixedContextValue(t, key, context) ?? none}
            />
          ))}
          <Row
            label={t("bugReports.context.browser", "Browser")}
            value={context.browser ?? none}
          />
          <Row
            label={t("bugReports.context.timezone", "Time zone")}
            value={context.timezone ?? none}
          />
          {/* NOTE: the recent errors read as the panel listed them (#556): one group with the
              count, each entry under a badge naming its kind, exceptions first. */}
          <Row
            label={
              recentErrorCount > 0
                ? t("bugReports.panel.recentErrors", "Recent errors ({{n}})", {
                    n: recentErrorCount,
                  })
                : t("bugReports.context.errors", "Recent errors")
            }
            value={
              recentErrorCount > 0 ? (
                <ul className="flex flex-col gap-3">
                  {context.errors?.map((recorded, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a stored, immutable list
                    <li key={`e${i}`} className={ERROR_ITEM_CLASS}>
                      <Badge variant="error" className="self-start font-sans">
                        {t("bugReports.context.exception", "Exception")}
                      </Badge>
                      <span className="break-all">{recorded.message}</span>
                      {/* NOTE: the error service's event, to go from the report to the full stack (#551). */}
                      {recorded.eventId && (
                        <span className="break-all text-text-secondary">
                          {t(
                            "bugReports.context.eventId",
                            "Error service event: {{id}}",
                            { id: recorded.eventId },
                          )}
                        </span>
                      )}
                      {recorded.stack && recorded.stack.length > 0 && (
                        <details>
                          <summary className="font-sans text-text-secondary">
                            {t("bugReports.context.stack", "Stack trace")}
                          </summary>
                          <ol className="flex flex-col gap-0.5 pt-1 break-all text-text-secondary">
                            {recorded.stack.map((line, j) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: an immutable list of lines
                              <li key={j}>{line}</li>
                            ))}
                          </ol>
                        </details>
                      )}
                    </li>
                  ))}
                  {context.requests?.map((request, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a stored, immutable list
                    <li key={`r${i}`} className={ERROR_ITEM_CLASS}>
                      <Badge variant="error" className="self-start font-sans">
                        {t("bugReports.context.requestKind", "Request")}
                      </Badge>
                      <span className="break-all">
                        {requestText(t, request)}
                      </span>
                    </li>
                  ))}
                  {/* NOTE: reports from before #550 carry the older shape. */}
                  {context.requestIds?.map((request, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: a stored, immutable list
                    <li key={`i${i}`} className={ERROR_ITEM_CLASS}>
                      <Badge variant="error" className="self-start font-sans">
                        {t("bugReports.context.requestKind", "Request")}
                      </Badge>
                      <span className="break-all">
                        {request.id}
                        {request.status !== undefined && ` · ${request.status}`}
                        {request.path && ` · ${request.path}`}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                none
              )
            }
          />
        </dl>
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold text-text-primary">
          {t("bugReports.details.server", "Added by the server")}
        </h3>
        <dl className="flex flex-col gap-2">
          <Row
            label={t("bugReports.server.reporter", "Reported by")}
            value={
              server.reporter.name
                ? `${server.reporter.name} (${server.reporter.email})`
                : server.reporter.email
            }
          />
          {viewer === "admin" && organizationOf(server) && (
            <Row
              label={t("bugReports.server.organization", "Organization")}
              value={
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <span>
                    {organizationOf(server)?.name}{" "}
                    <span className="text-text-muted">
                      {`(${organizationOf(server)?.slug})`}
                    </span>
                  </span>
                  {onFilterOrganization && (
                    <button
                      type="button"
                      className="text-xs text-accent hover:underline"
                      onClick={() => {
                        const organization = organizationOf(server);
                        if (organization) onFilterOrganization(organization);
                      }}
                    >
                      {t(
                        "bugReports.server.onlyThisOrganization",
                        "Show only its reports",
                      )}
                    </button>
                  )}
                </span>
              }
            />
          )}
          <Row
            label={t("bugReports.server.source", "Sent from")}
            value={
              server.mcpClient
                ? t("bugReports.server.sourceMcp", "MCP client {{name}}", {
                    name: server.mcpClient.name,
                  })
                : t("bugReports.server.sourceWeb", "The app")
            }
          />
          <Row
            label={t("bugReports.server.status", "Status")}
            value={<BugReportStatusBadge status={server.status} />}
          />
          <Row
            label={t("bugReports.server.createdAt", "Sent at")}
            value={formatDateTime(server.createdAt, i18n.language)}
          />
        </dl>
      </section>
    </div>
  );
}
