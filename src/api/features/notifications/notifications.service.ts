import type {
  EntityType,
  NotificationChannel,
  NotificationKind,
  OrgRole,
  Prisma,
} from "@/../generated/prisma/client";
import { BUG_REPORT_STATUSES } from "@/api/features/bug-reports/bug-reports.limits";
import { createJobIfAbsent } from "@/api/features/core/jobs/jobs.service";
import {
  AVATAR_SELECT,
  avatarUrlOf,
  ownerOf,
} from "@/api/features/core/principals/avatar";
import {
  EMAIL_RETRY,
  EMAIL_SEEN,
} from "@/api/features/notifications/comment-retraction";
import {
  emailDedupeKey,
  emailKeyOf,
  emailRunAt,
  NOTIFICATION_EMAIL_KIND,
} from "@/api/features/notifications/email/notification-email.service";
import { preferencesOf } from "@/api/features/notifications/preferences.service";
import {
  deliverDedupeKey,
  NOTIFICATION_DELIVER_KIND,
  pushRecipients,
} from "@/api/features/notifications/push/push.service";
import { sendToUser } from "@/api/features/realtime/realtime.service";
import {
  type ProjectViewer,
  visibleWhere,
} from "@/api/features/tasks/projects/projects.service";
import {
  nudgeAvailableAt,
  openReviewWhere,
} from "@/api/features/tasks/reviews/reviews.rules";
import type { Burst } from "@/api/lib/attempt-window";
import { instanceTransaction } from "@/api/lib/cross-org";
import { isMailEnabled } from "@/api/lib/mail";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { notificationFragment, PERSONAL_EXPORT_PATH } from "@/shared/deepLinks";
import { parseId } from "@/shared/ids";
import {
  isNotificationEmailKind,
  type NotificationEventKind,
  REVIEW_EVENTS,
} from "@/shared/notifications";
import {
  DEFAULT_ORGANIZATION_ID,
  isOrganizationAdmin,
} from "@/shared/organizations";

// NOTE: One row per recipient, channel and event (docs/notifications.md). The WEB rows are the Inbox
// the header bell counts; a PUSH row is one Web Push, sent by the `notification_deliver` job this
// module schedules in the same transaction (fazer-ai/projects#705, `push/push.service.ts`), and an
// EMAIL row one entry of an email, with a `notification_email` job (fazer-ai/projects#1377,
// `email/notification-email.service.ts`).

export interface NotificationDraft {
  userId: bigint;
  kind: NotificationKind;
  // NOTE: Names the event for this person without the channel, which is appended per row: every
  // notification of one event for one person shares it, so a replay lands on the rows that exist.
  dedupeBase: string;
  // NOTE: The organization of the event the notification is about (its activity's, or the
  // reminder's), which the row is stored in.
  orgId: bigint;
  actorId: bigint | null;
  activityId: bigint | null;
  entityType: EntityType | null;
  entityId: bigint | null;
  payload: Record<string, unknown>;
  // NOTE: channels this event must not reach for this person, though their preferences take it: a
  // mention added back to a comment they still hold a mention of there (fazer-ai/projects#267).
  skipChannels?: ReadonlySet<NotificationChannel>;
  // NOTE: for an event with a clock of its own that the row is compared with later
  // (fazer-ai/projects#1374, the report's read mark). The database's otherwise.
  createdAt?: Date;
}

export interface CreatedNotification {
  id: bigint;
  userId: bigint;
  channel: NotificationChannel;
  // NOTE: the organization the notification is in, whose per-person topic the push goes to
  // (fazer-ai/projects#646).
  orgId: bigint;
}

// NOTE: Turns drafts into rows on the channels each person enabled for that kind: the web when the
// person keeps it there, and push when they keep it there AND some browser of theirs is subscribed
// on a server with Web Push on (a PUSH row for someone with no browser would wait for nothing).
// `ON CONFLICT DO NOTHING` on the dedupeKey is what makes a replay create nothing: only the rows this
// call inserted come back, and only those get a realtime announcement and a delivery job.
export async function createNotifications(
  tx: TransactionClient,
  drafts: readonly NotificationDraft[],
  now: Date,
): Promise<CreatedNotification[]> {
  if (drafts.length === 0) return [];
  const userIds = [...new Set(drafts.map((draft) => draft.userId))];
  const preferences = await preferencesOf(userIds, tx);
  const pushable = await pushRecipients(
    tx,
    userIds.filter(
      (userId) => (preferences.get(userId)?.pushKinds.length ?? 0) > 0,
    ),
  );
  const rows: Prisma.NotificationCreateManyInput[] = [];
  for (const draft of drafts) {
    const prefs = preferences.get(draft.userId);
    if (!prefs) continue;
    const kind = draft.kind as NotificationEventKind;
    const channels: NotificationChannel[] = [];
    if (prefs.webKinds.includes(kind)) channels.push("WEB");
    if (prefs.pushKinds.includes(kind) && pushable.has(draft.userId)) {
      channels.push("PUSH");
    }
    if (
      isMailEnabled() &&
      isNotificationEmailKind(kind) &&
      prefs.emailKinds.includes(kind)
    ) {
      channels.push("EMAIL");
    }
    for (const channel of channels) {
      if (draft.skipChannels?.has(channel)) continue;
      rows.push({
        userId: draft.userId,
        orgId: draft.orgId,
        channel,
        kind: draft.kind,
        dedupeKey: `${draft.dedupeBase}:${channel}`,
        actorId: draft.actorId,
        activityId: draft.activityId,
        entityType: draft.entityType,
        entityId: draft.entityId,
        payload: draft.payload as Prisma.InputJsonValue,
        // NOTE: A web notification is delivered by being written: the Inbox reads it from here. A
        // push is sent by its job, which stamps it.
        sentAt: channel === "WEB" ? now : null,
        ...(draft.createdAt ? { createdAt: draft.createdAt } : {}),
      });
    }
  }
  if (rows.length === 0) return [];
  const created = await tx.notification.createManyAndReturn({
    data: rows,
    skipDuplicates: true,
    select: { id: true, userId: true, channel: true, orgId: true, kind: true },
  });
  for (const row of created) {
    if (row.channel === "EMAIL") {
      await createJobIfAbsent(tx, {
        kind: NOTIFICATION_EMAIL_KIND,
        dedupeKey: emailDedupeKey(row.id),
        payload: { notificationId: row.id.toString() },
        runAt: emailRunAt(row.kind, now),
        orgId: row.orgId,
      });
      continue;
    }
    if (row.channel !== "PUSH") continue;
    await createJobIfAbsent(tx, {
      kind: NOTIFICATION_DELIVER_KIND,
      dedupeKey: deliverDedupeKey(row.id),
      payload: { notificationId: row.id.toString() },
      runAt: now,
      orgId: row.orgId,
    });
  }
  return created;
}

// NOTE: A person as the recipient of a notification: themselves, with the admin view only when their
// role is ADMIN (a channel belongs to the person, not to a credential). The dispatcher decides who
// gets a notification with it.
//
// NOTE: `orgId` is organization 1 until the dispatcher runs in each activity's organization (S3,
// docs/organizations.md, section 7.3). This viewer only reads, so the value writes nothing.
// NOTE: in the organization of what is being dispatched (fazer-ai/projects#646): a person is told
// about a task of an organization only by what they may see there.
export function recipientViewer(
  userId: bigint,
  orgRole: OrgRole | null,
  orgId: bigint = DEFAULT_ORGANIZATION_ID,
): ProjectViewer {
  return {
    userId,
    visibleAs: userId,
    // NOTE: an admin of the organization sees what the `admin` scope sees there; `users.role` is
    // the instance operator and sees nothing inside it (fazer-ai/projects#646, section 2.3).
    isAdmin: isOrganizationAdmin(orgRole),
    orgId,
  };
}

// NOTE: After the commit, never inside the transaction: a push about a row that then rolled back
// would send every tab to count something that is not there. One event per person, whatever the
// number of rows; the client rereads the count. It names the web notifications this commit created
// (`created`), which is what a tab raises an OS notification for (fazer-ai/projects#186): ids are
// handed out before commit, so a tab cannot tell from the ids it reads which ones are new.
export function announceNotifications(
  created: readonly CreatedNotification[],
): void {
  const byUser = new Map<
    string,
    { orgId: bigint; userId: bigint; ids: string[] }
  >();
  for (const row of created) {
    if (row.channel !== "WEB") continue;
    const key = `${row.orgId}:${row.userId}`;
    const entry = byUser.get(key) ?? {
      orgId: row.orgId,
      userId: row.userId,
      ids: [],
    };
    entry.ids.push(row.id.toString());
    byUser.set(key, entry);
  }
  for (const { orgId, userId, ids } of byUser.values()) {
    sendToUser(orgId, userId, { type: "notifications.changed", created: ids });
  }
}

// NOTE: the person's Inbox in that organization changed (read, archived, retracted).
export function announceTo(orgId: bigint, userId: bigint): void {
  sendToUser(orgId, userId, { type: "notifications.changed" });
}

// ---------------------------------------------------------------------------------------------
// The Inbox
// ---------------------------------------------------------------------------------------------

export const NOTIFICATIONS_DEFAULT_LIMIT = 50;
export const NOTIFICATIONS_MAX_LIMIT = 200;

const NOTIFICATION_SELECT = {
  id: true,
  kind: true,
  entityType: true,
  entityId: true,
  entityNumber: true,
  payload: true,
  readAt: true,
  archivedAt: true,
  createdAt: true,
  actor: {
    select: {
      id: true,
      handle: true,
      name: true,
      ...AVATAR_SELECT,
      ownerId: true,
    },
  },
} as const satisfies Prisma.NotificationSelect;

type NotificationRow = Prisma.NotificationGetPayload<{
  select: typeof NOTIFICATION_SELECT;
}>;

interface SnapshotTask {
  id: string;
  title: string;
  projectId?: string;
}

interface SnapshotProject {
  id: string;
  title: string;
}

function snapshot(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === "object"
    ? (payload as Record<string, unknown>)
    : {};
}

// NOTE: Where the notification leads, as an in-app path. Built on read from the entity, never
// stored: a task keeps its id when it moves, and the host is the reader's. The fragment is the
// place inside it (fazer-ai/projects#340, `notificationFragment`): the comment, the description or
// the review block.
export function notificationPath(
  entityType: EntityType | null,
  entityId: bigint | null,
  fragment: string | null = null,
): string | null {
  if (entityId === null) return null;
  const at = fragment ? `#${fragment}` : "";
  if (entityType === "TASK") return `/t/${entityId}${at}`;
  if (entityType === "PROJECT") return `/p/${entityId}${at}`;
  return null;
}

function wireEntity(row: {
  entityType: EntityType | null;
  entityId: bigint | null;
  entityNumber: bigint | null;
}): bigint | null {
  if (row.entityType === "TASK" || row.entityType === "PROJECT") {
    return row.entityNumber;
  }
  return row.entityId;
}

export type NudgeState = "available" | "told_today";
type Nudge = { state: NudgeState; availableAt: string | null };

function partyOf(
  value: unknown,
): { id: string; handle: string; name: string | null } | null {
  const { id, handle, name } = snapshot(value);
  return typeof id === "string" && typeof handle === "string"
    ? { id, handle, name: typeof name === "string" ? name : null }
    : null;
}

// NOTE: `id` is the request the notification is about, kept since reminders exist, and
// `approver` and `requestedBy` are who it is with and who asked, as they were named when it was
// made; a row from before has none of them, and reads them as null. `nudge` is read now, never
// stored: on the notification that tells whoever asked that the request still waits (`stalled`),
// whether "Cobrar" can go (`available`) or the approver already heard today (`told_today`, with
// `nudgeAvailableAt` the start of the approver's next day), and null on every other event and once
// that request is over.
function reviewOf(
  value: unknown,
  nudges: Map<string, Nudge>,
): {
  event: (typeof REVIEW_EVENTS)[number];
  id: string | null;
  approver: ReturnType<typeof partyOf>;
  requestedBy: ReturnType<typeof partyOf>;
  nudge: NudgeState | null;
  nudgeAvailableAt: string | null;
} | null {
  const { event, id, approver, requestedBy } = snapshot(value);
  const known = REVIEW_EVENTS.find((each) => each === event);
  if (!known) return null;
  const reviewId = typeof id === "string" ? id : null;
  const nudge =
    known === "stalled" && reviewId !== null ? nudges.get(reviewId) : undefined;
  return {
    event: known,
    id: reviewId,
    approver: partyOf(approver),
    requestedBy: partyOf(requestedBy),
    nudge: nudge?.state ?? null,
    nudgeAvailableAt: nudge?.availableAt ?? null,
  };
}

// NOTE: for the `stalled` notifications among `rows`, whether a nudge of their request can go
// now: one read of the requests still open, judged by the nudge's own rule (`approverToldToday`).
async function nudgeStates(
  client: TransactionClient,
  rows: NotificationRow[],
  now: Date,
): Promise<Map<string, Nudge>> {
  const ids = [
    ...new Set(
      rows.flatMap((row) => {
        const { event, id } = snapshot(snapshot(row.payload).review);
        const parsed =
          event === "stalled" && typeof id === "string" ? parseId(id) : null;
        return parsed === null ? [] : [parsed];
      }),
    ),
  ];
  if (ids.length === 0) return new Map();
  const open = await client.taskWait.findMany({
    where: { id: { in: ids }, ...openReviewWhere() },
    select: {
      id: true,
      createdAt: true,
      approverToldAt: true,
      approver: {
        select: { timezone: true, owner: { select: { timezone: true } } },
      },
    },
  });
  return new Map(
    open.map((wait) => {
      const at = nudgeAvailableAt(wait, now);
      return [
        wait.id.toString(),
        at
          ? { state: "told_today", availableAt: at.toISOString() }
          : { state: "available", availableAt: null },
      ];
    }),
  );
}

function mergedFromOf(
  kind: string,
  payload: Record<string, unknown>,
): { id: string } | null {
  if (kind !== "merged") return null;
  const from = payload.mergedFrom as { id?: unknown } | undefined;
  return typeof from?.id === "string" ? { id: from.id } : null;
}

// NOTE: fazer-ai/projects#1317. Of the tasks the page's `merged` notices name, the ones this reader may
// open now: the notice names a task by number only to who sees it, since following a task does not
// keep its privacy from changing, and a private source's number says that task exists.
async function seenMergeSources(
  tx: TransactionClient,
  viewer: ProjectViewer,
  rows: readonly NotificationRow[],
): Promise<Set<string>> {
  const numbers = [
    ...new Set(
      rows.flatMap((row) => {
        const id = mergedFromOf(row.kind, snapshot(row.payload))?.id;
        return id !== undefined && /^\d+$/.test(id) ? [BigInt(id)] : [];
      }),
    ),
  ];
  if (numbers.length === 0) return new Set();
  const seen = await tx.task.findMany({
    where: {
      number: { in: numbers },
      deletedAt: null,
      project: visibleWhere(viewer),
    },
    select: { number: true },
  });
  return new Set(seen.map((task) => task.number.toString()));
}

function exportRequestOf(
  kind: NotificationKind,
  payload: Record<string, unknown>,
): {
  reason: "manual" | "deletion";
  deletionDueAt: string | null;
  organization: string | null;
} | null {
  if (kind !== "export_request") return null;
  const { reason, deletionDueAt } = snapshot(payload.exportRequest);
  const { name } = snapshot(payload.organization);
  return {
    reason: reason === "deletion" ? "deletion" : "manual",
    deletionDueAt: typeof deletionDueAt === "string" ? deletionDueAt : null,
    organization: typeof name === "string" ? name : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Bug reports (fazer-ai/projects#1251, bug-reports.notices.ts)
// ---------------------------------------------------------------------------------------------

const BUG_REPORT_EXCERPT_MAX = 140;

// NOTE: the start of a report's description on one line, cut on a character boundary with an ellipsis:
// what the operators' Inbox shows under "New bug report".
export function bugReportExcerpt(description: string): string {
  const line = description.replace(/\s+/g, " ").trim();
  const chars = [...line];
  if (chars.length <= BUG_REPORT_EXCERPT_MAX) return line;
  return `${chars
    .slice(0, BUG_REPORT_EXCERPT_MAX - 1)
    .join("")
    .trimEnd()}…`;
}

function bugReportIdOf(payload: unknown): bigint | null {
  const raw = snapshot(payload).reportId;
  return typeof raw === "string" ? parseId(raw) : null;
}

// NOTE: where an operator reads the report: the Admin's list with it open.
export function bugReportPath(raw: unknown): string | null {
  const id = typeof raw === "string" ? parseId(raw) : null;
  return id === null ? null : `/admin/bug-reports?report=${id}`;
}

// NOTE: the reports among `ids` that are still there to be read, with their descriptions: not deleted,
// and not in an organization hidden for deletion (docs/deletion.md). Read across organizations: a
// report is in its reporter's organization, and the notice in the operator's.
export async function readableBugReports(
  ids: readonly bigint[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await instanceTransaction((tx) =>
    tx.bugReport.findMany({
      where: { id: { in: [...ids] }, org: { deletedAt: null } },
      select: { id: true, description: true },
    }),
  );
  return new Map(rows.map((row) => [row.id.toString(), row.description]));
}

// NOTE: the same question by id alone, for the checks that only hide or refuse (every Inbox read, a
// push): no description is loaded for them.
export async function existingBugReports(
  ids: readonly bigint[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await instanceTransaction((tx) =>
    tx.bugReport.findMany({
      where: { id: { in: [...ids] }, org: { deletedAt: null } },
      select: { id: true },
    }),
  );
  return new Set(rows.map((row) => row.id.toString()));
}

// NOTE: why a bug report's push must not go (push.service.ts): reports off, the person no longer an
// instance operator (a new report's), or the report gone.
export async function bugReportReason(
  kind: "bug_report" | "bug_report_update",
  userId: bigint,
  payload: unknown,
): Promise<string | null> {
  if (!config.bugReports.enabled) return "bug_reports_off";
  if (kind === "bug_report") {
    const person = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    if (person?.role !== "ADMIN") return "not_an_operator";
  }
  const id = bugReportIdOf(payload);
  if (id === null || !(await existingBugReports([id])).has(id.toString())) {
    return "report_gone";
  }
  return null;
}

// NOTE: fazer-ai/projects#1374. Where whoever sent the report reads it: their Settings, in the report's
// organization, which is the notice's.
export function myBugReportPath(raw: unknown): string | null {
  const id = typeof raw === "string" ? parseId(raw) : null;
  return id === null ? null : `/settings/bug-reports?report=${id}`;
}

// NOTE: fazer-ai/projects#1374. The line under each `bug_report_update` notice, read now and never
// stored: the start of the reply it tells of (empty when the reply is images alone), or of the report
// when only its status moved. Only from the person's own reports in this organization.
async function updateExcerpts(
  viewer: ProjectViewer,
  rows: readonly NotificationRow[],
): Promise<Map<string, string>> {
  const updates = rows.flatMap((row) => {
    if (row.kind !== "bug_report_update") return [];
    const reportId = bugReportIdOf(row.payload);
    const raw = snapshot(row.payload).messageId;
    return reportId === null
      ? []
      : [
          {
            key: row.id.toString(),
            reportId,
            messageId: typeof raw === "string" ? parseId(raw) : null,
          },
        ];
  });
  if (updates.length === 0) return new Map();
  const own = { orgId: viewer.orgId, reporterId: viewer.visibleAs };
  const reports = await prisma.bugReport.findMany({
    where: { ...own, id: { in: updates.map((update) => update.reportId) } },
    select: { id: true, description: true },
  });
  const messages = await prisma.bugReportMessage.findMany({
    where: {
      id: { in: updates.flatMap(({ messageId }) => messageId ?? []) },
      report: own,
    },
    select: { id: true, body: true },
  });
  const reportText = new Map(reports.map((row) => [row.id, row.description]));
  const messageText = new Map(messages.map((row) => [row.id, row.body]));
  return new Map(
    updates.map(({ key, reportId, messageId }) => [
      key,
      bugReportExcerpt(
        (messageId === null
          ? reportText.get(reportId)
          : messageText.get(messageId)) ?? "",
      ),
    ]),
  );
}

// NOTE: fazer-ai/projects#1374. What the team did with the person's own report: its status when it moved
// (with the version, for `resolved`), and whether a reply came with it.
function bugReportUpdateOf(
  row: NotificationRow,
  excerpts: ReadonlyMap<string, string>,
) {
  if (row.kind !== "bug_report_update") return null;
  const payload = snapshot(row.payload);
  const id = bugReportIdOf(payload)?.toString();
  if (id === undefined) return null;
  return {
    id,
    status: BUG_REPORT_STATUSES.find((each) => each === payload.status) ?? null,
    version: typeof payload.version === "string" ? payload.version : null,
    reply: typeof payload.messageId === "string",
    excerpt: excerpts.get(row.id.toString()) || null,
  };
}

// NOTE: who may read the bug reports, as the Inbox is listed: an instance operator's session, or
// over MCP a credential of theirs (a key or an OAuth connection) that reaches the operator's tools with
// the `admin` scope (the callers decide which, as the routes they mirror do), and only while reports are
// on. `excerpts` holds the start of each report they name.
export interface BugReportReading {
  readable: boolean;
  excerpts: Map<string, string>;
}

// NOTE: fazer-ai/projects#843. Where the organization's use is shown against its limits.
export const STORAGE_NOTICE_PATH = "/settings/usage";

// NOTE: the threshold reached, with the use and the limit as they were then.
export function storageNoticeOf(payload: Record<string, unknown>): {
  threshold: number;
  usedBytes: number;
  allowedBytes: number;
} {
  const { threshold, usedBytes, allowedBytes } = snapshot(payload.storage);
  return {
    threshold: Number(threshold ?? 0),
    usedBytes: Number(usedBytes ?? 0),
    allowedBytes: Number(allowedBytes ?? 0),
  };
}

// NOTE: fazer-ai/projects#1671. The notice has no page: its line in the Inbox, which the bell shows cut,
// says all of it.
const AUTH_BURST_PATH = "/inbox?kind=auth_burst";

// NOTE: fazer-ai/projects#1671. Written by `notifyBurst` (attempt-watch.ts).
function authBurstOf(payload: Record<string, unknown>): AuthBurstNotice {
  const { ip, attempts, kinds, since, until } =
    payload as unknown as AuthBurstNotice;
  return { ip, attempts, kinds, since, until };
}

export interface AuthBurstNotice {
  ip: string;
  attempts: number;
  kinds: Burst["kinds"];
  since: string;
  until: string;
}

export function serializeNotification(
  row: NotificationRow,
  nudges: Map<string, Nudge> = new Map(),
  reports: BugReportReading = { readable: false, excerpts: new Map() },
  sources: ReadonlySet<string> = new Set(),
  updates: ReadonlyMap<string, string> = new Map(),
  asOperator = false,
) {
  const payload = snapshot(row.payload);
  const reportId =
    row.kind === "bug_report"
      ? (bugReportIdOf(payload)?.toString() ?? null)
      : null;
  return {
    id: row.id.toString(),
    kind: row.kind,
    actor: row.actor
      ? {
          id: row.actor.id.toString(),
          handle: row.actor.handle,
          name: row.actor.name,
          kind: row.actor.kind,
          avatarUrl: avatarUrlOf(row.actor),
          // NOTE: An agent's owner, so "an agent created this for you" says whose agent it was.
          owner: ownerOf(row.actor),
        }
      : null,
    entityType: row.entityType,
    // NOTE: a task or a project by its number in the organization, its id on the wire (S4b),
    // written with the row (`entity_number`), so a purged task's notification still has it.
    entityId: wireEntity(row)?.toString() ?? null,
    // NOTE: fazer-ai/projects#979. A request to export one's Pessoal names no task or project: it leads
    // to the export page with "Meu Pessoal" chosen.
    // NOTE: fazer-ai/projects#1251. A bug report's notice opens the report in the Admin, only for
    // whoever can open it now: anyone else keeps the notice without a link, so opening it stays in
    // the Inbox instead of a page that turns them away.
    path:
      row.kind === "bug_report"
        ? reports.readable
          ? bugReportPath(reportId)
          : null
        : row.kind === "bug_report_update"
          ? myBugReportPath(payload.reportId)
          : row.kind === "export_request"
            ? PERSONAL_EXPORT_PATH
            : row.kind === "storage_threshold"
              ? STORAGE_NOTICE_PATH
              : row.kind === "auth_burst"
                ? AUTH_BURST_PATH
                : notificationPath(
                    row.entityType,
                    wireEntity(row),
                    notificationFragment(row.kind, row.entityType, payload),
                  ),
    task: (payload.task as SnapshotTask | undefined) ?? null,
    project: (payload.project as SnapshotProject | undefined) ?? null,
    excerpt: typeof payload.excerpt === "string" ? payload.excerpt : null,
    // NOTE: fazer-ai/projects#267. A read notification of a comment deleted since, or of a mention
    // edited out of it: it stays, without the excerpt.
    commentDeleted: payload.commentDeleted === true,
    dueAt: typeof payload.dueAt === "string" ? payload.dueAt : null,
    // NOTE: fazer-ai/projects#259. For a `review` notification, which event of the request it is.
    review: reviewOf(payload.review, nudges),
    // NOTE: fazer-ai/projects#979. For an `export_request`, why it was sent: an owner or admin asked
    // (`manual`), or the organization's deletion was scheduled (`deletion`, with its due date).
    exportRequest: exportRequestOf(row.kind, payload),
    // NOTE: fazer-ai/projects#1241. For a `merged`, the task merged into this one, by number.
    // NOTE: fazer-ai/projects#1317. Only when the reader sees that task (`seenMergeSources`).
    mergedFrom: ((from) => (from && sources.has(from.id) ? from : null))(
      mergedFromOf(row.kind, payload),
    ),
    // NOTE: fazer-ai/projects#1251. For a `bug_report`, which report, and the start of its text read
    // from the report now, only for whoever can read the reports (null otherwise).
    bugReport:
      reportId === null
        ? null
        : {
            id: reportId,
            excerpt: reports.readable
              ? (reports.excerpts.get(reportId) ?? null)
              : null,
          },
    bugReportUpdate: bugReportUpdateOf(row, updates),
    // NOTE: fazer-ai/projects#843. For a `storage_threshold`, the threshold and the use then.
    storage: row.kind === "storage_threshold" ? storageNoticeOf(payload) : null,
    // NOTE: fazer-ai/projects#1671. For an `auth_burst`, the address, how many attempts of each kind and
    // between when, only for whoever reads as an operator, like the start of a bug report.
    authBurst:
      row.kind === "auth_burst" && asOperator ? authBurstOf(payload) : null,
    readAt: row.readAt?.toISOString() ?? null,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export type NotificationView = ReturnType<typeof serializeNotification>;

// NOTE: fazer-ai/projects#974. A cursor is an id, 0 included; one too large for a row reads as the
// largest an id can be, which lists everything below it (`before`) or nothing (`through`).
const MAX_ID = 9223372036854775807n;
export function notificationCursor(raw: string): bigint {
  const value = BigInt(raw);
  return value > MAX_ID ? MAX_ID : value;
}

export interface NotificationFilter {
  unread?: boolean;
  ids?: bigint[];
  kinds?: NotificationKind[];
  archived?: boolean;
  // NOTE: fazer-ai/projects#228. The unread ones first, newest first, then the read ones, newest
  // first: the bell's panel, so an unread notification older than the newest read ones is in it.
  unreadFirst?: boolean;
  // NOTE: fazer-ai/projects#974. A cursor, the id of the last notification already read: the page
  // continues below it, so notifications that arrive between two reads neither repeat nor skip a row,
  // as an offset does. `through` reads everything from the newest down to that id, included: the
  // reread of what a list holds. Neither moves `total`, which is always the whole list's.
  before?: bigint;
  through?: bigint;
  // NOTE: fazer-ai/projects#1350. One row per task: see "Grouped by task" below.
  grouped?: boolean;
  limit: number;
  offset: number;
}

// NOTE: The Inbox is the web channel, and only what the credential reading it can open NOW. A notification was made for someone
// who could see its entity then, but access changes (a membership removed, a task moved into a
// private project), and a credential can see less than its person: an ADMIN's key without the
// `admin` scope does not see other people's private projects, so it must not read their titles,
// projects and excerpts here either. The recipient is the viewer's `visibleAs` (an agent reads its
// owner's Inbox) and the rule is the one the task and the project are read with
// (`taskVisibleWhere`, `visibleWhere`), so a task or a project in the trash, which opens as a 404, is
// hidden with its notifications and does not keep the bell lit (fazer-ai/projects#228; until then
// only privacy was checked, as in the activity feed, which has to report deletions). An entity that no longer exists at all is hidden, since nothing says who
// may see it.
//
// NOTE: Answers "which of the entities this Inbox names are hidden", a set bounded by the rows of one
// person, and filters with a positive `notIn` per type, never a negated visibility predicate.
// NOTE: fazer-ai/projects#1311. The organization is named here besides row-level security, so an
// installation without that barrier (RLS_BYPASS_ACCEPTED) never lists, counts or marks in one
// organization a notification delivered in another.
async function inboxWhere(
  client: TransactionClient,
  viewer: ProjectViewer,
): Promise<Prisma.NotificationWhereInput> {
  const own: Prisma.NotificationWhereInput = {
    orgId: viewer.orgId,
    userId: viewer.visibleAs,
    channel: "WEB",
  };
  const named = await client.notification.findMany({
    where: {
      ...own,
      entityType: { in: ["TASK", "PROJECT"] },
      entityId: { not: null },
    },
    distinct: ["entityType", "entityId"],
    select: { entityType: true, entityId: true },
  });
  const taskIds: bigint[] = [];
  const projectIds: bigint[] = [];
  for (const row of named) {
    if (row.entityId === null) continue;
    (row.entityType === "TASK" ? taskIds : projectIds).push(row.entityId);
  }
  const [tasks, projects] = await Promise.all([
    taskIds.length === 0
      ? []
      : client.task.findMany({
          where: {
            id: { in: taskIds },
            deletedAt: null,
            project: visibleWhere(viewer),
          },
          select: { id: true },
        }),
    projectIds.length === 0
      ? []
      : client.project.findMany({
          where: { AND: [{ id: { in: projectIds } }, visibleWhere(viewer)] },
          select: { id: true },
        }),
  ]);
  const hidden = (ids: bigint[], visible: { id: bigint }[]) => {
    const seen = new Set(visible.map((row) => row.id));
    return ids.filter((id) => !seen.has(id));
  };
  const hiddenTasks = hidden(taskIds, tasks);
  const hiddenProjects = hidden(projectIds, projects);
  const hiddenReports = await goneBugReportNotices(client, own);
  // NOTE: fazer-ai/projects#1671. Who stopped being an operator no longer sees where attempts came from.
  const operator = await client.user.count({
    where: { id: viewer.visibleAs, role: "ADMIN" },
  });
  if (operator === 0) own.kind = { not: "auth_burst" };
  if (
    hiddenTasks.length === 0 &&
    hiddenProjects.length === 0 &&
    hiddenReports.length === 0
  )
    return own;
  return {
    AND: [
      own,
      ...(hiddenReports.length > 0 ? [{ id: { notIn: hiddenReports } }] : []),
      {
        OR: [
          { entityType: null },
          { entityType: { notIn: ["TASK", "PROJECT"] } },
          { entityType: "TASK", entityId: { notIn: hiddenTasks } },
          { entityType: "PROJECT", entityId: { notIn: hiddenProjects } },
        ],
      },
    ],
  };
}

// NOTE: fazer-ai/projects#1251. The person's bug report notices whose report is gone (deleted by its
// reporter, purged with its organization, or in one hidden for deletion): hidden like a task that no
// longer exists, so they neither list nor keep the bell lit. Bounded by the person's own rows.
// NOTE: fazer-ai/projects#1374. With bug reports off, the notices about the person's own reports are
// hidden too: Settings has no Reports page to open them in.
async function goneBugReportNotices(
  client: TransactionClient,
  own: Prisma.NotificationWhereInput,
): Promise<bigint[]> {
  const rows = await client.notification.findMany({
    where: { ...own, kind: { in: ["bug_report", "bug_report_update"] } },
    select: { id: true, kind: true, payload: true },
  });
  if (rows.length === 0) return [];
  const ids = rows.flatMap((row) => {
    const id = bugReportIdOf(row.payload);
    return id === null ? [] : [id];
  });
  const readable = await existingBugReports([...new Set(ids)]);
  return rows
    .filter((row) => {
      if (row.kind === "bug_report_update" && !config.bugReports.enabled)
        return true;
      const id = bugReportIdOf(row.payload);
      return id === null || !readable.has(id.toString());
    })
    .map((row) => row.id);
}

function unreadWhere(
  inbox: Prisma.NotificationWhereInput,
): Prisma.NotificationWhereInput {
  return { AND: [inbox, { readAt: null, archivedAt: null }] };
}

function kindsWhere(
  kinds: readonly NotificationKind[] | undefined,
): Prisma.NotificationWhereInput {
  return kinds && kinds.length > 0 ? { kind: { in: [...kinds] } } : {};
}

// NOTE: fazer-ai/projects#1350. `unreadGrouped` is what the bell shows: the unread ones of a task are one.
export async function countUnread(
  viewer: ProjectViewer,
): Promise<{ unread: number; unreadGrouped: number }> {
  return prisma.$transaction(
    async (tx) => {
      const where = unreadWhere(await inboxWhere(tx, viewer));
      return {
        unread: await tx.notification.count({ where }),
        unreadGrouped: await countGroups(tx, where),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

// ---------------------------------------------------------------------------------------------
// Grouped by task (fazer-ai/projects#1350)
// ---------------------------------------------------------------------------------------------

// NOTE: Grouped on read, never stored: the unread notifications of a task are one row, and the ones
// read together stay one, since a write stamps them all with one `readAt` (and one `archivedAt`). What
// arrives later is unread, so it is another row and a row already read never changes.
const GROUP_BY = ["entityId", "readAt", "archivedAt"] as const;

const ofTask = {
  entityType: "TASK",
  entityId: { not: null },
} as const satisfies Prisma.NotificationWhereInput;

const notOfTask: Prisma.NotificationWhereInput = {
  OR: [
    { entityType: null },
    { entityType: { not: "TASK" } },
    { entityId: null },
  ],
};

interface GroupKey {
  entityId: bigint | null;
  readAt: Date | null;
  archivedAt: Date | null;
}

function groupKeyOf(row: GroupKey): string {
  return [row.entityId, row.readAt?.getTime(), row.archivedAt?.getTime()].join(
    "|",
  );
}

function sameGroup(row: GroupKey): Prisma.NotificationWhereInput {
  return {
    entityType: "TASK",
    entityId: row.entityId,
    readAt: row.readAt,
    archivedAt: row.archivedAt,
  };
}

async function countGroups(
  tx: TransactionClient,
  where: Prisma.NotificationWhereInput,
): Promise<number> {
  const tasks = await tx.notification.groupBy({
    by: [...GROUP_BY],
    where: { AND: [where, ofTask] },
  });
  const others = await tx.notification.count({
    where: { AND: [where, notOfTask] },
  });
  return tasks.length + others;
}

// NOTE: `ids` name rows whole: the groups that hold any of them, not a group cut down to them.
async function groupsHolding(
  tx: TransactionClient,
  inbox: Prisma.NotificationWhereInput,
  ids: bigint[],
): Promise<Prisma.NotificationWhereInput> {
  const rows = await tx.notification.findMany({
    where: { AND: [inbox, { id: { in: ids } }, ofTask] },
    select: { entityId: true, readAt: true, archivedAt: true },
  });
  const keys = new Map(rows.map((row) => [groupKeyOf(row), row]));
  return { OR: [{ id: { in: ids } }, ...[...keys.values()].map(sameGroup)] };
}

interface Group {
  // NOTE: the newest first.
  ids: bigint[];
  // NOTE: the newest notification of each person in the row, whose badge is read from it.
  actorRows: bigint[];
  shown: bigint[];
  oldestComment: bigint | null;
  moreComments: number;
}

interface GroupedPage {
  // NOTE: the newest notification of each row of the page, then `groups` by its id, only for the rows
  // that hold more than one, and `extra`, the other notifications those rows need.
  rows: NotificationRow[];
  groups: Map<bigint, Group>;
  extra: NotificationRow[];
  more: boolean;
}

// NOTE: how many lines of a group are listed before plain comments are only counted. Everything that is
// not a plain comment is always listed.
const GROUP_LINES = 3;

async function groupedPageOf(
  tx: TransactionClient,
  where: Prisma.NotificationWhereInput,
  filter: NotificationFilter,
): Promise<GroupedPage> {
  const take = filter.offset + filter.limit + 1;
  const { before } = filter;
  const tasks = await tx.notification.groupBy({
    by: [...GROUP_BY],
    where: { AND: [where, ofTask] },
    // NOTE: the cursor is on the row's place, its newest id, never on the notifications inside it: a
    // row that starts above the cursor would otherwise come back cut in half.
    ...(before !== undefined
      ? { having: { id: { _max: { lt: before } } } }
      : {}),
    _max: { id: true },
    _count: true,
    orderBy: { _max: { id: "desc" } },
    take,
  });
  const others = await tx.notification.findMany({
    where: {
      AND: [
        where,
        notOfTask,
        ...(before !== undefined ? [{ id: { lt: before } }] : []),
      ],
    },
    orderBy: { id: "desc" },
    take,
    select: { id: true },
  });
  const places = [
    ...tasks.flatMap((task) =>
      task._max.id === null
        ? []
        : [{ id: task._max.id, task: task._count > 1 ? task : null }],
    ),
    ...others.map((row) => ({ id: row.id, task: null })),
  ].sort((a, b) => (a.id < b.id ? 1 : -1));
  const window = places.slice(filter.offset, take);
  const more = window.length > filter.limit;
  const page = window.slice(0, filter.limit);

  const several = page.flatMap(({ task }) => (task ? [task] : []));
  const members =
    several.length === 0
      ? []
      : await tx.notification.findMany({
          where: { AND: [where, { OR: several.map(sameGroup) }] },
          orderBy: { id: "desc" },
          select: {
            id: true,
            kind: true,
            actorId: true,
            entityId: true,
            readAt: true,
            archivedAt: true,
          },
        });
  // NOTE: a notification already read outlives its comment, which is no longer a place to open.
  const deleted = new Set(
    members.length === 0
      ? []
      : (
          await tx.notification.findMany({
            where: {
              AND: [
                where,
                { OR: several.map(sameGroup) },
                { payload: { path: ["commentDeleted"], equals: true } },
              ],
            },
            select: { id: true },
          })
        ).map((row) => row.id),
  );
  const byKey = Map.groupBy(members, groupKeyOf);
  const groups = new Map<bigint, Group>();
  const needed = new Set(page.map(({ id }) => id));
  for (const { id, task } of page) {
    const rows = task ? byKey.get(groupKeyOf(task)) : undefined;
    if (!rows) continue;
    const comments = rows.filter((row) => row.kind === "comment");
    const listed = new Set(
      comments
        .slice(0, Math.max(0, GROUP_LINES - (rows.length - comments.length)))
        .map((row) => row.id),
    );
    const byActor = new Map<bigint, bigint>();
    for (const row of rows) {
      if (row.actorId !== null && !byActor.has(row.actorId)) {
        byActor.set(row.actorId, row.id);
      }
    }
    const group: Group = {
      ids: rows.map((row) => row.id),
      actorRows: [...byActor.values()],
      shown: rows
        .filter((row) => row.kind !== "comment" || listed.has(row.id))
        .map((row) => row.id),
      oldestComment:
        (comments.findLast((row) => !deleted.has(row.id)) ?? comments.at(-1))
          ?.id ?? null,
      moreComments: comments.length - listed.size,
    };
    groups.set(id, group);
    for (const each of [...group.shown, ...group.actorRows]) needed.add(each);
    if (group.oldestComment !== null) needed.add(group.oldestComment);
  }
  const loaded = new Map(
    (
      await tx.notification.findMany({
        where: { id: { in: [...needed] } },
        select: NOTIFICATION_SELECT,
      })
    ).map((row) => [row.id, row]),
  );
  const rows = page.flatMap(({ id }) => loaded.get(id) ?? []);
  const heads = new Set(rows.map((row) => row.id));
  return {
    rows,
    groups,
    extra: [...loaded.values()].filter((row) => !heads.has(row.id)),
    more,
  };
}

// NOTE: what a row of several says on the wire. `path` is where a click leads: the oldest comment of
// the row that still exists, so the person reads on from there, or where its newest notification leads.
function groupView(
  group: Group | undefined,
  viewOf: (id: bigint) => NotificationView | undefined,
) {
  if (!group) return null;
  const items = group.shown.flatMap((id) => viewOf(id) ?? []);
  const comments = [
    ...group.shown.filter((id) => viewOf(id)?.kind !== "comment"),
    ...(group.oldestComment === null ? [] : [group.oldestComment]),
  ]
    .sort((a, b) => (a < b ? -1 : 1))
    .flatMap((id) => viewOf(id) ?? [])
    .filter((view) => view.path?.includes("#c-"));
  const newest = group.ids[0];
  return {
    count: group.ids.length,
    ids: group.ids.map(String),
    actors: group.actorRows.flatMap((id) => viewOf(id)?.actor ?? []),
    path:
      (comments.find((view) => !view.commentDeleted) ?? comments[0])?.path ??
      (newest === undefined ? null : (viewOf(newest)?.path ?? null)),
    items,
    moreComments: group.moreComments,
  };
}

export type NotificationGroup = NonNullable<ReturnType<typeof groupView>>;

// NOTE: The page `where` selects, newest first, or with `unreadFirst` the unread ones before the read
// ones, each newest first: two reads, the second only for what the unread ones leave of the page.
async function pageOf(
  tx: TransactionClient,
  where: Prisma.NotificationWhereInput,
  filter: NotificationFilter,
): Promise<NotificationRow[]> {
  const read = (
    part: Prisma.NotificationWhereInput,
    skip: number,
    take: number,
  ) =>
    take <= 0
      ? Promise.resolve([])
      : tx.notification.findMany({
          where: { AND: [where, part] },
          orderBy: { id: "desc" },
          skip,
          take,
          select: NOTIFICATION_SELECT,
        });
  if (!filter.unreadFirst) return read({}, filter.offset, filter.limit);
  const unreadRows = await read({ readAt: null }, filter.offset, filter.limit);
  if (unreadRows.length === filter.limit) return unreadRows;
  const unreadTotal = await tx.notification.count({
    where: { AND: [where, { readAt: null }] },
  });
  const readRows = await read(
    { readAt: { not: null } },
    Math.max(0, filter.offset - unreadTotal),
    filter.limit - unreadRows.length,
  );
  return [...unreadRows, ...readRows];
}

// NOTE: Newest first. Archived notifications leave the list unless asked for (`archived: true` lists
// only them). The same function answers REST and MCP, so the two lists cannot differ. `unread` is the
// whole unread count, the bell's; `kindUnread` is the unread count of the kinds asked for (the whole
// one when none is), what a list filtered by kind shows next to its rows (fazer-ai/projects#228).
export async function listNotifications(
  viewer: ProjectViewer,
  filter: NotificationFilter,
  // NOTE: fazer-ai/projects#1251. Whether the caller reads as an instance operator (their session
  // on REST, on MCP a key or an OAuth connection that reaches the operator's tools): only then does a `bug_report` notice carry its link and the
  // start of the report, and only while reports are on, and an `auth_burst` one its details.
  options: { asOperator?: boolean } = {},
): Promise<{
  data: (NotificationView & { group: NotificationGroup | null })[];
  total: number;
  unread: number;
  kindUnread: number;
  limit: number;
  offset: number;
  nextCursor: string | null;
}> {
  const [
    total,
    rows,
    unread,
    kindUnread,
    nudges,
    more,
    sources,
    groups,
    extra,
  ] = await prisma.$transaction(
    async (tx) => {
      const inbox = await inboxWhere(tx, viewer);
      const where: Prisma.NotificationWhereInput = {
        AND: [
          inbox,
          {
            archivedAt: filter.archived ? { not: null } : null,
            ...(filter.unread ? { readAt: null } : {}),
            ...(filter.ids && !filter.grouped
              ? { id: { in: filter.ids } }
              : {}),
            ...kindsWhere(filter.kinds),
          },
          ...(filter.ids && filter.grouped
            ? [await groupsHolding(tx, inbox, filter.ids)]
            : []),
        ],
      };
      if (filter.grouped) {
        const page = await groupedPageOf(tx, where, filter);
        const all = [...page.rows, ...page.extra];
        return [
          await countGroups(tx, where),
          page.rows,
          await countGroups(tx, unreadWhere(inbox)),
          await countGroups(
            tx,
            unreadWhere({ AND: [inbox, kindsWhere(filter.kinds)] }),
          ),
          await nudgeStates(tx, all, new Date()),
          page.more,
          await seenMergeSources(tx, viewer, all),
          page.groups,
          page.extra,
        ] as const;
      }
      const read = await pageOf(
        tx,
        {
          AND: [
            where,
            {
              ...(filter.before !== undefined || filter.through !== undefined
                ? {
                    id: {
                      ...(filter.before !== undefined
                        ? { lt: filter.before }
                        : {}),
                      ...(filter.through !== undefined
                        ? { gte: filter.through }
                        : {}),
                    },
                  }
                : {}),
            },
          ],
        },
        // NOTE: one row past a full newest-first page says, in this same snapshot, whether the list
        // goes on below it, so the last page of an exact multiple of the limit says it is the last
        // (Codex r4 and r10 on #980).
        filter.unreadFirst ? filter : { ...filter, limit: filter.limit + 1 },
      );
      const more = !filter.unreadFirst && read.length > filter.limit;
      const page = more ? read.slice(0, filter.limit) : read;
      return [
        await tx.notification.count({ where }),
        page,
        await tx.notification.count({ where: unreadWhere(inbox) }),
        await tx.notification.count({
          where: unreadWhere({ AND: [inbox, kindsWhere(filter.kinds)] }),
        }),
        await nudgeStates(tx, page, new Date()),
        more,
        await seenMergeSources(tx, viewer, page),
        new Map<bigint, Group>(),
        [] as NotificationRow[],
      ] as const;
    },
    { isolationLevel: "RepeatableRead" },
  );
  const readable = options.asOperator === true && config.bugReports.enabled;
  const reports: BugReportReading = {
    readable,
    excerpts: new Map(),
  };
  if (readable) {
    const ids = rows.flatMap((row) => {
      const id = row.kind === "bug_report" ? bugReportIdOf(row.payload) : null;
      return id === null ? [] : [id];
    });
    for (const [id, description] of await readableBugReports(ids)) {
      reports.excerpts.set(id, bugReportExcerpt(description));
    }
  }
  const updates = await updateExcerpts(viewer, rows);
  const views = new Map(
    [...rows, ...extra].map((row) => [
      row.id,
      serializeNotification(
        row,
        nudges,
        reports,
        sources,
        updates,
        options.asOperator === true,
      ),
    ]),
  );
  return {
    data: rows.flatMap((row) => {
      const view = views.get(row.id);
      return view
        ? [
            {
              ...view,
              group: groupView(groups.get(row.id), (id) => views.get(id)),
            },
          ]
        : [];
    }),
    total,
    unread,
    kindUnread,
    limit: filter.limit,
    offset: filter.offset,
    // NOTE: the last id of a page with more below it; the next read passes it as `before`. Never with
    // `unreadFirst`, whose grouped order no id continues: that one pages by `offset` (Codex r2 on #980).
    nextCursor: more ? String(rows[rows.length - 1]?.id) : null,
  };
}

// NOTE: `kinds` narrows "all" to those kinds, so "Mark all read" on a list filtered by kind marks
// what the list shows and nothing it hides (fazer-ai/projects#228).
export type MarkTarget =
  { all: true; kinds?: NotificationKind[] } | { ids: bigint[] };

// NOTE: Idempotent: a notification already read keeps the moment it was first read, and an id that
// is not the caller's (or not a web notification) is ignored rather than refused, so a list of ids
// read on one tab and archived on another never fails. Answers how many changed and the unread count
// after the write.
export async function markRead(
  tx: TransactionClient,
  viewer: ProjectViewer,
  target: MarkTarget,
  now: Date,
): Promise<{ updated: number; unread: number }> {
  const inbox = await inboxWhere(tx, viewer);
  const { count } = await tx.notification.updateMany({
    where: {
      AND: [
        inbox,
        {
          readAt: null,
          ...("ids" in target
            ? { id: { in: target.ids } }
            : kindsWhere(target.kinds)),
        },
      ],
    },
    data: { readAt: now },
  });
  const unread = await tx.notification.count({ where: unreadWhere(inbox) });
  return { updated: count, unread };
}

// NOTE: fazer-ai/projects#1408. The way back: the notification counts as unread again, where it was in
// the list (the order is the id's), and nothing is delivered again. An archived one is ignored like an
// id that is not the caller's: unread and archived is a state the counts leave out.
// The email still waiting its minutes looks at `readAt` when it goes, so its entry is closed here as
// seen: the person did see it (docs/notifications.md, "Checked when it goes").
export async function markUnread(
  tx: TransactionClient,
  viewer: ProjectViewer,
  ids: bigint[],
): Promise<{ updated: number; unread: number }> {
  const inbox = await inboxWhere(tx, viewer);
  const flipped = await tx.notification.updateManyAndReturn({
    where: {
      AND: [
        inbox,
        { id: { in: ids }, readAt: { not: null }, archivedAt: null },
      ],
    },
    data: { readAt: null },
    select: { dedupeKey: true },
  });
  if (flipped.length > 0)
    await tx.notification.updateMany({
      where: {
        userId: viewer.visibleAs,
        channel: "EMAIL",
        dedupeKey: { in: flipped.map(emailKeyOf) },
        sentAt: null,
        OR: [{ error: null }, { error: { startsWith: EMAIL_RETRY } }],
      },
      data: { sentAt: new Date(), error: EMAIL_SEEN },
    });
  const unread = await tx.notification.count({ where: unreadWhere(inbox) });
  return { updated: flipped.length, unread };
}

// NOTE: Archiving takes the notification out of the list; it is read by then, so it never keeps the
// bell lit from a list nobody looks at.
export async function archiveNotifications(
  tx: TransactionClient,
  viewer: ProjectViewer,
  ids: bigint[],
  now: Date,
): Promise<{ updated: number; unread: number }> {
  const inbox = await inboxWhere(tx, viewer);
  // NOTE: archived first, which locks every row: one marked unread at the same moment by another tab is
  // either refused there or still found unread here (fazer-ai/projects#1408).
  const { count } = await tx.notification.updateMany({
    where: { AND: [inbox, { id: { in: ids }, archivedAt: null }] },
    data: { archivedAt: now },
  });
  await tx.notification.updateMany({
    where: {
      AND: [inbox, { id: { in: ids }, archivedAt: now, readAt: null }],
    },
    data: { readAt: now },
  });
  const unread = await tx.notification.count({ where: unreadWhere(inbox) });
  return { updated: count, unread };
}
