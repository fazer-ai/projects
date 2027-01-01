import { createHash } from "node:crypto";
import type { NotificationKind, Prisma } from "@/../generated/prisma/client";
import {
  EMAIL_RETRY,
  EMAIL_SEEN,
  EMAIL_SENDING,
  keepersOf,
} from "@/api/features/notifications/comment-retraction";
import {
  type EmailEntry,
  notificationEmail,
} from "@/api/features/notifications/email/notification-email.text";
import {
  notificationPath,
  STORAGE_NOTICE_PATH,
} from "@/api/features/notifications/notifications.service";
import {
  DEFAULT_EMAIL_LOCALE,
  preferencesFor,
} from "@/api/features/notifications/preferences.service";
import {
  commentReason,
  DELIVERY_SELECT,
  reasonNotToSend,
} from "@/api/features/notifications/push/push.service";
import { reportError } from "@/api/lib/error-reporting";
import { inLocale, type Locale } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { isMailEnabled, MailDeliveryError, sendMail } from "@/api/lib/mail";
import prisma from "@/api/lib/prisma";
import config from "@/config";
import { notificationFragment } from "@/shared/deepLinks";
import { isNotificationEmailKind } from "@/shared/notifications";

// Notification emails (fazer-ai/projects#1377, docs/notifications.md, "Email"). An event a person keeps
// on email writes an EMAIL row and a job of its own, due five minutes later (a reminder's, at once).
// The first job due sends one email with every pending row about the same task or project, so the
// wait counts from the first event, and a row written while an email goes out still has its own job.

export const NOTIFICATION_EMAIL_KIND = "notification_email";

export const EMAIL_WAIT_MS = 5 * 60 * 1000;

// NOTE: settings are the person's, not an organization's, so the path carries no slug.
const SETTINGS_PATH = "/settings/notifications";

export function emailDedupeKey(notificationId: bigint): string {
  return `notification:${notificationId}`;
}

export function emailRunAt(kind: NotificationKind, now: Date): Date {
  return kind === "reminder" ? now : new Date(now.getTime() + EMAIL_WAIT_MS);
}

// NOTE: a function, not a constant: push.service.ts reaches this module through
// notifications.service.ts, so `DELIVERY_SELECT` may not exist yet when this file loads.
const emailSelect = () =>
  ({
    ...DELIVERY_SELECT,
    activityId: true,
    error: true,
    createdAt: true,
  }) as const satisfies Prisma.NotificationSelect;

type EmailRow = Prisma.NotificationGetPayload<{
  select: ReturnType<typeof emailSelect>;
}>;

export type EmailOutcome =
  { sent: number } | { skipped: string } | { retry: string };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function commentIdOf(row: { payload: unknown }): string | null {
  const id = record(row.payload).commentId;
  return typeof id === "string" ? id : null;
}

// NOTE: the two marks of the batch a row's job sends. The batch is found by them, never by that row,
// which may have closed on its own (already read, opted out) while the others wait for a retry.
const sendingOf = (leadId: bigint) => `${EMAIL_SENDING}${leadId}`;
const retryOf = (leadId: bigint) => `${EMAIL_RETRY}${leadId}`;

async function closeRows(ids: readonly bigint[], now: Date, error: string) {
  await prisma.notification.updateMany({
    where: { id: { in: [...ids] }, sentAt: null },
    data: { sentAt: now, error },
  });
}

interface Batch {
  entries: (EmailEntry & { row: EmailRow })[];
  locale: Locale;
}

// NOTE: takes the pending entries under their lock, leaves out what no longer goes, and marks the
// rest as being sent in this row's batch. A comment's deletion or edit locks the same rows
// (comment-retraction.ts), so it either comes first and is seen here, or finds them handed out. The
// organization is locked first, as the push does (`claimForSending`).
async function claimBatch(
  lead: EmailRow,
  now: Date,
): Promise<Batch | { skipped: string }> {
  const sending = sendingOf(lead.id);
  const retrying = retryOf(lead.id);
  return prisma.$transaction(async (tx) => {
    const [organization] = await tx.$queryRaw<
      { gone: boolean; suspended: boolean }[]
    >`
      SELECT deleted_at IS NOT NULL AS "gone", suspended_at IS NOT NULL AS "suspended"
      FROM organizations
      WHERE id = ${lead.orgId}
      FOR KEY SHARE
    `;
    const where = {
      userId: lead.userId,
      orgId: lead.orgId,
      channel: "EMAIL",
      sentAt: null,
      ...(lead.kind === "reminder"
        ? { id: lead.id }
        : {
            entityType: lead.entityType,
            entityId: lead.entityId,
            kind: { not: "reminder" },
          }),
    } satisfies Prisma.NotificationWhereInput;
    const candidates = await tx.notification.findMany({
      where,
      select: { id: true },
    });
    await tx.$queryRaw`
      SELECT id FROM notifications
      WHERE id = ANY(${candidates.map((row) => row.id)}::bigint[])
      ORDER BY id FOR UPDATE
    `;
    const locked = await tx.notification.findMany({
      where: {
        AND: [where, { id: { in: candidates.map((row) => row.id) } }],
      },
      orderBy: { id: "asc" },
      select: emailSelect(),
    });
    const own = locked.find((row) => row.id === lead.id);
    const close = (ids: readonly bigint[], error: string) =>
      tx.notification.updateMany({
        where: { id: { in: [...ids] } },
        data: { sentAt: now, error },
      });
    // NOTE: a run died with this batch at the mail server. Resend refuses a repeat by its key; SMTP
    // has none, so the batch is closed rather than risked twice (docs/email.md).
    const resumed = locked.some((row) => row.error === sending);
    if (resumed && config.mail.provider === "smtp") {
      await close(
        locked.filter((row) => row.error === sending).map((row) => row.id),
        "delivery_unknown",
      );
      return { skipped: "delivery_unknown" };
    }
    // NOTE: closed, or in another row's batch, whose job sends it or tries again.
    if (
      !resumed &&
      own?.error !== null &&
      !locked.some((row) => row.error === retrying)
    )
      return { skipped: "nothing_to_send" };
    const pending = locked.filter((row) =>
      resumed
        ? row.error === sending
        : row.error === null || row.error === retrying,
    );
    if (!organization || organization.gone || organization.suspended) {
      const reason = organization?.suspended
        ? "organization_suspended"
        : "organization_deleted";
      await close(
        pending.map((row) => row.id),
        reason,
      );
      return { skipped: reason };
    }

    const preferences = await preferencesFor(lead.userId, tx);
    const twins = new Map(
      (
        await tx.notification.findMany({
          where: { dedupeKey: { in: pending.map(webKeyOf) } },
          select: {
            dedupeKey: true,
            kind: true,
            readAt: true,
            archivedAt: true,
          },
        })
      ).map((twin) => [twin.dedupeKey, twin]),
    );
    const seen = async (
      row: EmailRow,
      kind: NotificationKind,
    ): Promise<boolean> => {
      const twin = twins.get(webKeyOf(row));
      if (twin) return twin.readAt !== null || twin.archivedAt !== null;
      // NOTE: an edit that adds or removes a mention replaces the comment's web notification with one
      // of another key, and the person may have read that one. A comment read before it named the
      // person says nothing of the mention.
      const commentId = commentIdOf(row);
      if (commentId === null) return false;
      const others = await tx.notification.findMany({
        where: {
          userId: row.userId,
          channel: "WEB",
          kind: {
            in: kind === "mention" ? ["mention"] : ["mention", "comment"],
          },
          payload: { path: ["commentId"], equals: commentId },
        },
        select: { readAt: true, archivedAt: true },
      });
      return (
        others.length > 0 &&
        others.every((each) => each.readAt !== null || each.archivedAt !== null)
      );
    };
    // NOTE: the mention was edited out, and the person would have heard of the comment anyway: the
    // Inbox kept it as a comment (`demote`), or would have with the web on. Only a mention the comment
    // was written with: one an edit added came after the comment's own entry, which speaks for it.
    const heardAnyway = async (row: EmailRow): Promise<boolean> => {
      const commentId = commentIdOf(row);
      if (
        commentId === null ||
        row.activityId === null ||
        row.entityType === null ||
        row.entityId === null
      )
        return false;
      const activity = await tx.activity.findUnique({
        where: { id: row.activityId },
        select: { action: true },
      });
      if (activity?.action !== "comment.created") return false;
      if (twins.get(webKeyOf(row))?.kind === "comment") return true;
      const keepers = await keepersOf(
        tx,
        { entityType: row.entityType, entityId: row.entityId },
        commentId,
        [row.userId],
      );
      return keepers.has(row.userId);
    };
    // NOTE: fazer-ai/projects#1577. Only the last crossing says how the storage is: an older one stays
    // unsent once a later one was written, on any channel and seen or not.
    const crossedAgain = async (row: EmailRow): Promise<boolean> => {
      const { crossedAt } = record(record(row.payload).storage);
      if (row.kind !== "storage_threshold" || typeof crossedAt !== "string")
        return false;
      const later = await tx.notification.findFirst({
        where: {
          userId: row.userId,
          orgId: row.orgId,
          kind: "storage_threshold",
          payload: { path: ["storage", "crossedAt"], gt: crossedAt },
        },
        select: { id: true },
      });
      return later !== null;
    };
    const demoted: bigint[] = [];
    const judge = async (
      row: EmailRow,
    ): Promise<string | Batch["entries"][number]> => {
      let kind: NotificationKind = row.kind;
      let comment = await commentReason(tx, row);
      if (comment === "mention_removed" && (await heardAnyway(row))) {
        kind = "comment";
        comment = await commentReason(tx, { ...row, kind });
        demoted.push(row.id);
      }
      if (typeof comment === "string") return comment;
      if (await seen(row, kind)) return EMAIL_SEEN;
      if (await crossedAgain(row)) return "superseded";
      const since = isNotificationEmailKind(kind)
        ? preferences.emailSince[kind]
        : undefined;
      // NOTE: turned off since, or turned off and on again: what was waiting then stays unsent.
      if (!isNotificationEmailKind(kind) || !since || row.createdAt < since)
        return "opted_out";
      const payload = record(row.payload);
      return {
        row,
        kind,
        actor: row.actor,
        payload:
          comment && "excerpt" in payload
            ? { ...payload, excerpt: comment.excerpt }
            : payload,
      };
    };
    const entries: Batch["entries"] = [];
    const left = new Map<string, bigint[]>();
    // NOTE: a mention added to a comment already waiting here takes that comment's place, as in the
    // Inbox (`supersedeUnseenComments`), but only a mention that goes: hence the mentions first.
    const told = new Set<string>();
    const mentionsFirst = [
      ...pending.filter((row) => row.kind === "mention"),
      ...pending.filter((row) => row.kind !== "mention"),
    ];
    for (const row of mentionsFirst) {
      const commentId = commentIdOf(row);
      const verdict =
        row.kind === "comment" && commentId !== null && told.has(commentId)
          ? "superseded"
          : await judge(row);
      if (row.kind === "mention" && commentId && typeof verdict !== "string")
        told.add(commentId);
      if (typeof verdict === "string")
        left.set(verdict, [...(left.get(verdict) ?? []), row.id]);
      else entries.push(verdict);
    }
    // NOTE: kept as what it is told as, like the web row (`demote`), or a mention added back later
    // would find this one and not be emailed (`mentionHolders`).
    if (demoted.length > 0)
      await tx.notification.updateMany({
        where: { id: { in: demoted } },
        data: { kind: "comment" },
      });
    entries.sort((a, b) => (a.row.id < b.row.id ? -1 : 1));
    for (const [reason, ids] of left) await close(ids, reason);
    if (entries.length === 0)
      return { skipped: [...left.keys()][0] ?? "nothing_to_send" };
    await tx.notification.updateMany({
      where: { id: { in: entries.map((entry) => entry.row.id) } },
      data: { error: sending },
    });
    return {
      entries,
      locale: preferences.emailLocale ?? DEFAULT_EMAIL_LOCALE,
    };
  });
}

function webKeyOf(row: { dedupeKey: string }): string {
  return `${row.dedupeKey.slice(0, -":EMAIL".length)}:WEB`;
}

export function emailKeyOf(web: { dedupeKey: string }): string {
  return `${web.dedupeKey.slice(0, -":WEB".length)}:EMAIL`;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export async function deliverNotificationEmail(
  notificationId: bigint,
  now: Date,
  { lastAttempt = false }: { lastAttempt?: boolean } = {},
): Promise<EmailOutcome> {
  const lead = await prisma.notification.findUnique({
    where: { id: notificationId },
    select: emailSelect(),
  });
  if (lead?.channel !== "EMAIL") return { skipped: "nothing_to_send" };
  const marked = [sendingOf(lead.id), retryOf(lead.id)];
  if (
    lead.sentAt !== null &&
    (await prisma.notification.count({
      where: { userId: lead.userId, sentAt: null, error: { in: marked } },
    })) === 0
  )
    return { skipped: "nothing_to_send" };
  const person = await prisma.user.findUnique({
    where: { id: lead.userId },
    select: { email: true },
  });
  // NOTE: about the person and the task, the same for every entry; each one's own job closes its row
  // the same way, and what this job had marked closes with it.
  const reason = !isMailEnabled()
    ? "mail_off"
    : !person?.email
      ? "no_address"
      : await reasonNotToSend(lead);
  if (reason || !person?.email) {
    await prisma.notification.updateMany({
      where: {
        userId: lead.userId,
        sentAt: null,
        OR: [{ id: lead.id }, { error: { in: marked } }],
      },
      data: { sentAt: now, error: reason ?? "no_address" },
    });
    return { skipped: reason ?? "no_address" };
  }
  const batch = await claimBatch(lead, now);
  if ("skipped" in batch) return batch;
  const { entries, locale } = batch;
  const ids = entries.map((entry) => entry.row.id);
  const organization = await prisma.organization.findUnique({
    where: { id: lead.orgId },
    select: { slug: true, name: true },
  });
  const base = config.publicUrl.replace(/\/$/, "");
  // NOTE: the first entry's place in the task, the oldest thing the person has not seen.
  const [first] = entries;
  const path =
    (lead.kind === "storage_threshold" ? STORAGE_NOTICE_PATH : null) ??
    notificationPath(
      lead.entityType,
      lead.entityNumber,
      first
        ? notificationFragment(first.kind, lead.entityType, first.payload)
        : null,
    ) ??
    "/inbox";
  const home = `${base}${organization ? `/${organization.slug}` : ""}`;
  const mail = inLocale(locale, () =>
    notificationEmail({
      entries,
      organization: organization?.name ?? "",
      isTask: lead.entityType === "TASK",
      url: `${home}${path}`,
      // NOTE: fazer-ai/projects#1577. The storage's switch exists only where the person is an owner or
      // admin; the others are the same in every organization.
      settingsUrl: `${lead.kind === "storage_threshold" ? home : base}${SETTINGS_PATH}`,
    }),
  );
  try {
    await sendMail({
      to: person.email,
      ...mail,
      // NOTE: the ids are this database's sequence, so the key names the installation first
      // (`bugReportMailKey`), and the text last: an email that changed before its retry is another.
      idempotencyKey: `notification-${digest(config.publicUrl)}-${lead.id}-${digest(mail.text)}`,
    });
  } catch (error) {
    const retryable =
      error instanceof MailDeliveryError && error.retryable && !lastAttempt;
    logger.warn(
      { error, notificationId: lead.id.toString(), retryable },
      "Notification email failed",
    );
    if (!retryable) {
      await closeRows(ids, now, "mail_failed");
      reportError(error, { route: "notification_email", lost: true });
      return { skipped: "mail_failed" };
    }
    await prisma.notification.updateMany({
      where: { id: { in: ids }, sentAt: null },
      data: { error: retryOf(lead.id) },
    });
    return { retry: error.message };
  }
  await prisma.notification.updateMany({
    where: { id: { in: ids }, sentAt: null },
    data: { sentAt: now, error: null },
  });
  return { sent: ids.length };
}
