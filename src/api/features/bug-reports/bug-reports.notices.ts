import type { BugReportStatusName } from "@/api/features/bug-reports/bug-reports.limits";
import {
  createJobIfAbsent,
  type JobHandler,
  registerJobHandler,
} from "@/api/features/core/jobs/jobs.service";
import { ACTIVE_USER_WHERE } from "@/api/features/core/principals/active-user";
import {
  announceNotifications,
  announceTo,
  createNotifications,
} from "@/api/features/notifications/notifications.service";
import { preferencesFor } from "@/api/features/notifications/preferences.service";
import { instanceTransaction } from "@/api/lib/cross-org";
import logger from "@/api/lib/logger";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { parseId } from "@/shared/ids";

// NOTE: fazer-ai/projects#1251, the port of the template's #762 (docs/bug-reports.md, "The operators are
// told in the app"). A new report tells every instance operator (`users.role` ADMIN) in the Inbox, and
// by Web Push for whoever keeps the kind there, except whoever sent it, through the notification layer
// of projects (`createNotifications`, so each person's preferences decide the channels).
//
// The report is stored in its reporter's organization, and an operator reads the reports across all of
// them, so the notice cannot live in the report's: it goes to the organization the operator was in last
// (`users.last_org_id`, while still a member of it, not hidden for deletion and not suspended), else the
// oldest one they are a member of, which is where their Inbox opens. An operator with no organization has no Inbox and
// gets nothing. The row carries only `{ reportId }`, with no actor: the Inbox reads the start of the text
// from the report when it is listed, and only for whoever can read the reports then
// (`withBugReports` in notifications.service.ts).
//
// The writing is a job created in the report's own transaction, so a report never commits without its
// notices due, and the job writes in each operator's organization, which the report's transaction cannot.

export const BUG_REPORT_NOTICE_KIND = "bug_report_notice";

export function noticeJobKey(reportId: bigint): string {
  return `bug_report:${reportId}`;
}

// NOTE: inside the report's transaction, which is in the report's organization.
export async function scheduleReportNotices(
  tx: TransactionClient,
  reportId: bigint,
  orgId: bigint,
  now: Date,
): Promise<void> {
  await createJobIfAbsent(tx, {
    kind: BUG_REPORT_NOTICE_KIND,
    dedupeKey: noticeJobKey(reportId),
    payload: { reportId: reportId.toString() },
    runAt: now,
    orgId,
  });
}

interface Recipient {
  userId: bigint;
  orgId: bigint;
}

// NOTE: who is told of a report, and in which organization, read across organizations (the operators'
// memberships are in theirs). Null when nothing is due: reports off, the report gone, or its
// organization hidden for deletion (docs/deletion.md: nothing of it goes out).
async function recipientsOf(reportId: bigint): Promise<Recipient[] | null> {
  return instanceTransaction(async (tx) => {
    const report = await tx.bugReport.findUnique({
      where: { id: reportId },
      select: {
        reporterId: true,
        org: { select: { deletedAt: true } },
      },
    });
    if (!report || report.org.deletedAt !== null) return null;
    const operators = await tx.user.findMany({
      where: {
        role: "ADMIN",
        kind: "HUMAN",
        id: { not: report.reporterId },
        ...ACTIVE_USER_WHERE,
      },
      select: {
        id: true,
        lastOrgId: true,
        organizationMemberships: {
          where: { organization: { deletedAt: null } },
          orderBy: [{ createdAt: "asc" }, { orgId: "asc" }],
          select: {
            orgId: true,
            organization: { select: { suspendedAt: true } },
          },
        },
      },
      orderBy: { id: "asc" },
    });
    return operators.flatMap((operator) => {
      // NOTE: an organization suspended since is one the operator cannot open (`OrganizationGate`) and
      // whose push never goes, so an active one comes first, and a suspended one only when it is all
      // they have.
      const memberships = operator.organizationMemberships;
      const active = memberships.filter((m) => !m.organization.suspendedAt);
      const orgs = (active.length > 0 ? active : memberships).map(
        (m) => m.orgId,
      );
      const home =
        orgs.find((orgId) => orgId === operator.lastOrgId) ?? orgs[0];
      return home === undefined ? [] : [{ userId: operator.id, orgId: home }];
    });
  });
}

// NOTE: idempotent: each row's dedupe key names the report and the person, so a job run again writes
// nothing it already wrote.
export async function noticeNewReport(
  reportId: bigint,
  now: Date,
): Promise<number> {
  if (!config.bugReports.enabled) return 0;
  const recipients = await recipientsOf(reportId);
  if (!recipients || recipients.length === 0) return 0;
  const byOrg = new Map<bigint, bigint[]>();
  for (const { userId, orgId } of recipients) {
    byOrg.set(orgId, [...(byOrg.get(orgId) ?? []), userId]);
  }
  let written = 0;
  for (const [orgId, userIds] of byOrg) {
    const created = await runInOrganization(orgId, null, () =>
      prisma.$transaction((tx) =>
        createNotifications(
          tx,
          userIds.map((userId) => ({
            userId,
            kind: "bug_report" as const,
            dedupeBase: `bug_report:${reportId}:${userId}`,
            orgId,
            actorId: null,
            activityId: null,
            entityType: null,
            entityId: null,
            payload: { reportId: reportId.toString() },
          })),
          now,
        ),
      ),
    );
    announceNotifications(created);
    written += created.length;
  }
  return written;
}

const runNotice: JobHandler = async (job, { now }) => {
  const raw = (job.payload as { reportId?: unknown } | null)?.reportId;
  const reportId = typeof raw === "string" ? parseId(raw) : null;
  if (reportId !== null) await noticeNewReport(reportId, now);
  return { result: "done" };
};

// NOTE: returns what puts back the handler registered before (`registerJobHandler`), for a test.
export function registerBugReportJobs(): () => void {
  return registerJobHandler(BUG_REPORT_NOTICE_KIND, runNotice);
}

// NOTE: fazer-ai/projects#1374, the port of the template's #982 (docs/bug-reports.md, "The reporter is
// told in the app"). What the team did, for the reporter's Inbox: ids and the status, never a text (the
// Inbox reads the reply from the conversation when it is listed).
export interface ReportUpdate {
  messageId?: bigint;
  status?: BugReportStatusName;
  // NOTE: the version a move into resolved names.
  version?: string | null;
  // NOTE: the report's event clock, the one its read mark is compared with.
  at: Date;
}

// NOTE: whether the reporter is still an active member of the report's organization, which is not
// hidden for deletion: anyone else is told nothing, in the app or by email.
export async function isActiveReporter(
  tx: TransactionClient,
  report: { orgId: bigint; reporterId: bigint },
): Promise<boolean> {
  const member = await tx.organizationMember.findFirst({
    where: {
      orgId: report.orgId,
      userId: report.reporterId,
      user: { deactivatedAt: null },
      organization: { deletedAt: null },
    },
    select: { userId: true },
  });
  return member !== null;
}

// NOTE: tells the reporter, in the report's organization, inside the transaction that made the change
// and under the report's row lock. One unread notice per report: any unread one is taken out and what it
// said (the reply, the status) goes into the new one, which so rises to the top of the Inbox. Nobody is
// told of what they did themselves. Returns what to run once the transaction committed: the open tabs
// read again.
export async function notifyReporter(
  tx: TransactionClient,
  report: { id: bigint; orgId: bigint; reporterId: bigint },
  update: ReportUpdate,
  actorId: bigint | null,
  now: Date = new Date(),
): Promise<() => void> {
  const { orgId, reporterId } = report;
  const reportId = report.id.toString();
  const { status, version, messageId, at } = update;
  const told = actorId !== reporterId && (await isActiveReporter(tx, report));
  const web =
    told &&
    (await preferencesFor(reporterId, tx)).webKinds.includes(
      "bug_report_update",
    );
  const earlier: Record<string, unknown> = {};
  let corrected = 0;
  if (web) {
    const unread = await tx.$queryRaw<
      { id: bigint; payload: Record<string, unknown> }[]
    >`
      DELETE FROM notifications
      WHERE org_id = ${orgId} AND user_id = ${reporterId} AND channel = 'WEB'
        AND kind = 'bug_report_update' AND read_at IS NULL
        AND payload->>'reportId' = ${reportId}
      RETURNING id, payload`;
    // NOTE: more than one when the reporter marked a read one unread again (fazer-ai/projects#1408): the
    // newest word on each thing stands.
    for (const { payload } of unread.sort((a, b) => (a.id < b.id ? -1 : 1)))
      Object.assign(earlier, payload);
    // NOTE: and one marked unread again may say what a newer one, already read, replaced: a status or a
    // reply is kept only while it is the report's last, with the version the report has now.
    if (!status && earlier.status) {
      const current = await tx.bugReport.findUnique({
        where: { id: report.id },
        select: { status: true, resolvedVersion: true },
      });
      delete earlier.version;
      if (current?.status.toLowerCase() !== earlier.status)
        delete earlier.status;
      else if (current?.status === "RESOLVED" && current.resolvedVersion)
        earlier.version = current.resolvedVersion;
    }
    // NOTE: what the reporter wrote themselves, an operator on their own report, never told them anything,
    // so it replaces nothing.
    if (!messageId && typeof earlier.messageId === "string") {
      const newer = await tx.bugReportMessage.findFirst({
        where: {
          reportId: report.id,
          role: "ADMIN",
          id: { gt: BigInt(earlier.messageId) },
          OR: [{ authorId: null }, { authorId: { not: reporterId } }],
        },
        select: { id: true },
      });
      if (newer) delete earlier.messageId;
    }
  } else if (status) {
    // NOTE: no new notice for what they did themselves, nor with the Inbox turned off, but one still
    // unread never keeps a status that is no longer the report's.
    corrected = await tx.$executeRaw`
      UPDATE notifications
      SET payload = (payload - 'version') || ${JSON.stringify({
        status,
        ...(version ? { version } : {}),
      })}::jsonb
      WHERE org_id = ${orgId} AND user_id = ${reporterId} AND channel = 'WEB'
        AND kind = 'bug_report_update' AND read_at IS NULL
        AND payload->>'reportId' = ${reportId} AND payload ? 'status'`;
  }
  // NOTE: a status always brings its own version, so a reopened report never keeps the old one.
  const { version: _version, status: _status, ...kept } = earlier;
  const created = told
    ? await createNotifications(
        tx,
        [
          {
            userId: reporterId,
            kind: "bug_report_update",
            dedupeBase: `bug_report_update:${reportId}:${at.getTime()}:${reporterId}`,
            orgId,
            actorId: null,
            activityId: null,
            entityType: null,
            entityId: null,
            payload: {
              ...(status ? kept : earlier),
              reportId,
              ...(status ? { status } : {}),
              ...(status && version ? { version } : {}),
              ...(messageId ? { messageId: messageId.toString() } : {}),
            },
            createdAt: at,
          },
        ],
        now,
      )
    : [];
  return () => {
    announceNotifications(created);
    if (corrected > 0) announceTo(orgId, reporterId);
  };
}

// NOTE: the reporter opened the report: its notices up to their read mark are read, the same mark the
// dot on the menu follows, so a reply they have not seen keeps both.
export async function readReportNotices(
  tx: TransactionClient,
  report: { id: bigint; orgId: bigint; reporterId: bigint },
): Promise<number> {
  return tx.$executeRaw`
    UPDATE notifications n
    SET read_at = clock_timestamp()
    FROM bug_reports b
    WHERE b.id = ${report.id} AND n.org_id = ${report.orgId}
      AND n.user_id = ${report.reporterId} AND n.channel = 'WEB'
      AND n.kind = 'bug_report_update' AND n.read_at IS NULL
      AND n.payload->>'reportId' = ${report.id.toString()}
      AND n.created_at <= b.reporter_read_at`;
}

// NOTE: a report its reporter deleted takes its notices along, theirs and wherever each operator's is,
// and the open Inboxes read again. After the commit of the delete: the notices are in other
// organizations, which the reporter's transaction cannot reach. One left behind (the process stopped
// in between) is hidden by the Inbox anyway, since its report is gone.
export async function retractReportNotices(reportId: bigint): Promise<void> {
  const told = await instanceTransaction(async (tx) => {
    const where = {
      kind: { in: ["bug_report" as const, "bug_report_update" as const] },
      payload: { path: ["reportId"], equals: reportId.toString() },
    };
    const rows = await tx.notification.findMany({
      where: { ...where, channel: "WEB" },
      select: { userId: true, orgId: true },
      distinct: ["userId", "orgId"],
    });
    await tx.notification.deleteMany({ where });
    return rows;
  });
  for (const { orgId, userId } of told) announceTo(orgId, userId);
}

// NOTE: by the id a route or a tool takes. One that names no report retracts nothing. Best effort: a
// failure is logged and the Inbox hides the notice anyway.
export async function retractReportNoticesOf(id: string): Promise<void> {
  const reportId = parseId(id);
  if (reportId === null) return;
  try {
    await retractReportNotices(reportId);
  } catch (error) {
    logger.warn({ error, reportId: id }, "Bug report notices not retracted");
  }
}
