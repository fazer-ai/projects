import { sendNotification } from "web-push";
import type { Prisma } from "@/../generated/prisma/client";
import { ACTIVE_USER_WHERE } from "@/api/features/core/principals/active-user";
import { PUSH_SENDING } from "@/api/features/notifications/comment-retraction";
import {
  bugReportPath,
  bugReportReason,
  myBugReportPath,
  notificationPath,
  recipientViewer,
  STORAGE_NOTICE_PATH,
} from "@/api/features/notifications/notifications.service";
import { pushEndpointAllowed } from "@/api/features/notifications/push/push.settings";
import { pushText } from "@/api/features/notifications/push/push.text";
import { excerptOf } from "@/api/features/tasks/comments/comments.service";
import { visibleWhere } from "@/api/features/tasks/projects/projects.service";
import { taskVisibleWhere } from "@/api/features/tasks/tasks/tasks.service";
import {
  getLocaleFromHeader,
  inLocale,
  type Locale,
  translate,
} from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { isOrganizationSuspended } from "@/api/lib/organization-suspension";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { notificationFragment } from "@/shared/deepLinks";
import { taskNotificationTag } from "@/shared/notifications";
import {
  isOrganizationAdmin,
  organizationRoleOf,
} from "@/shared/organizations";

// Web Push (fazer-ai/projects#705, docs/notifications.md, "Web Push"). A browser subscribes from
// Settings → Notifications; the dispatcher writes a PUSH row for each event a person keeps on push
// while they have a subscription, and the `notification_deliver` job sends it to every enabled
// subscription of theirs. A PUSH row is the log of that delivery: `sentAt` once it was attempted,
// `error` when nothing went out.

export const NOTIFICATION_DELIVER_KIND = "notification_deliver";

export function deliverDedupeKey(notificationId: bigint): string {
  return `notification:${notificationId}`;
}

// NOTE: a push service's answers that say the subscription is gone for good (RFC 8030, section 7.3):
// the browser unsubscribed, or the endpoint expired.
const GONE_STATUSES = new Set([404, 410]);

// NOTE: the deliveries that may fail in a row before the subscription stops being used.
export const PUSH_MAX_FAILURES = 5;

// NOTE: how long a push service keeps a push for a browser that is offline. A day: a reminder or a
// mention older than that is in the Inbox, and arriving then would only be noise.
export const PUSH_TTL_SECONDS = 24 * 60 * 60;

// NOTE: how long one request to a push service may take. web-push has no default, so a service that
// accepts the connection and never answers would hold the job past its claim TTL (docs/jobs.md);
// with this bound and the browsers sent to at once, a run ends well inside it, and a request that
// times out counts as a failure of that browser (Codex r2 on #758).
export const PUSH_REQUEST_TIMEOUT_MS = 10_000;

const TITLE_MAX = 120;
// NOTE: fazer-ai/projects#1671. Room for a burst of attempts of every kind; push services take 4 KB.
export const PUSH_BODY_MAX = 400;

export function pushChannelOn(): boolean {
  return config.push !== null;
}

export interface PushRequest {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface PushSendOptions {
  TTL: number;
  timeout: number;
  urgency: "normal" | "high";
  vapidDetails: { subject: string; publicKey: string; privateKey: string };
}

// NOTE: the one place a push leaves the server, swapped in tests. Answers the push service's status;
// a status that is not 2xx comes back as a thrown error carrying `statusCode`, as web-push throws it.
export const pushTransport: {
  send: (
    subscription: PushRequest,
    payload: string,
    options: PushSendOptions,
  ) => Promise<{ statusCode: number }>;
} = {
  send: (subscription, payload, options) =>
    sendNotification(subscription, payload, options),
};

function statusOf(error: unknown): number | null {
  if (error && typeof error === "object" && "statusCode" in error) {
    const status = (error as { statusCode: unknown }).statusCode;
    return typeof status === "number" ? status : null;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------------------------

export class PushEndpointRefusedError extends Error {
  constructor() {
    super("push endpoint not allowed");
    this.name = "PushEndpointRefusedError";
  }
}

export class PushChannelOffError extends Error {
  constructor() {
    super("web push is not configured on this server");
    this.name = "PushChannelOffError";
  }
}

export interface SubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent: string | null;
  acceptLanguage: string | null;
}

// NOTE: One row per endpoint. The same browser signed in to another account moves to that account
// (the push service knows a browser, not a person), and subscribing again revives a subscription the
// failures had disabled, since the browser just proved it is there.
export async function savePushSubscription(
  tx: TransactionClient,
  userId: bigint,
  input: SubscriptionInput,
): Promise<{ id: bigint }> {
  const push = config.push;
  if (!push) throw new PushChannelOffError();
  if (!pushEndpointAllowed(input.endpoint, push)) {
    throw new PushEndpointRefusedError();
  }
  const locale: Locale = getLocaleFromHeader(input.acceptLanguage);
  const data = {
    userId,
    p256dh: input.p256dh,
    auth: input.auth,
    userAgent: input.userAgent,
    locale,
    failures: 0,
    disabledAt: null,
  };
  return tx.pushSubscription.upsert({
    where: { endpoint: input.endpoint },
    create: { endpoint: input.endpoint, ...data },
    update: data,
    select: { id: true },
  });
}

// NOTE: Only the caller's own: an endpoint someone else's browser holds is left alone, and answers the
// same as one that does not exist.
export async function deletePushSubscription(
  tx: TransactionClient,
  userId: bigint,
  endpoint: string,
): Promise<boolean> {
  const { count } = await tx.pushSubscription.deleteMany({
    where: { userId, endpoint },
  });
  return count > 0;
}

// NOTE: whether this endpoint is one of the caller's live subscriptions, which is how a browser
// tells "push is on here" apart from "this browser once subscribed for someone else".
export async function pushSubscriptionState(
  userId: bigint,
  endpoint: string | null,
): Promise<{ subscribed: boolean; disabled: boolean }> {
  if (!endpoint) return { subscribed: false, disabled: false };
  const row = await prisma.pushSubscription.findFirst({
    where: { userId, endpoint },
    select: { disabledAt: true },
  });
  return { subscribed: row !== null, disabled: row?.disabledAt != null };
}

// NOTE: the people among `userIds` with at least one enabled subscription: only they get PUSH rows.
export async function pushRecipients(
  tx: TransactionClient,
  userIds: readonly bigint[],
): Promise<Set<bigint>> {
  if (!pushChannelOn() || userIds.length === 0) return new Set();
  const rows = await tx.pushSubscription.findMany({
    where: { userId: { in: [...userIds] }, disabledAt: null },
    distinct: ["userId"],
    select: { userId: true },
  });
  return new Set(rows.map((row) => row.userId));
}

// ---------------------------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------------------------

export const DELIVERY_SELECT = {
  id: true,
  orgId: true,
  userId: true,
  channel: true,
  kind: true,
  dedupeKey: true,
  entityType: true,
  entityId: true,
  entityNumber: true,
  payload: true,
  sentAt: true,
  actor: { select: { handle: true, name: true } },
} as const satisfies Prisma.NotificationSelect;

export type DeliveryRow = Prisma.NotificationGetPayload<{
  select: typeof DELIVERY_SELECT;
}>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

// NOTE: why a PUSH (or an EMAIL, fazer-ai/projects#1377) row was not sent, or null when it may go: the person and the entity are checked
// again now, since access can change while the job waits. The comment (deleted, or the mention
// edited out of it) is checked under the row's lock, in `claimForSending`.
export async function reasonNotToSend(
  row: DeliveryRow,
): Promise<string | null> {
  const person = await prisma.user.findFirst({
    where: { id: row.userId, ...ACTIVE_USER_WHERE },
    select: { role: true },
  });
  if (!person) return "recipient_inactive";
  // NOTE: fazer-ai/projects#887. Nothing of a suspended organization reaches a member, a push neither:
  // its title and excerpt are the organization's content. The row is closed, not delayed, and the
  // browser's subscription stays, since it serves the person's other organizations (Codex r9 on #895).
  if (await isOrganizationSuspended(row.orgId)) return "organization_suspended";
  const role = await organizationRoleOf(prisma, row.orgId, row.userId);
  if (role === null) return "not_a_member";
  // NOTE: fazer-ai/projects#1251. A bug report's push goes only while reports are on, to someone still
  // an instance operator, and while the report is there to be read (not deleted, its organization
  // not hidden for deletion).
  // NOTE: fazer-ai/projects#1374. The one about the person's own report the same, operator or not.
  if (row.kind === "bug_report" || row.kind === "bug_report_update") {
    const reason = await bugReportReason(row.kind, row.userId, row.payload);
    if (reason) return reason;
  }
  // NOTE: fazer-ai/projects#843. The storage is its owners' and admins' to free: one who stopped being
  // either while this waited is told nothing.
  if (row.kind === "storage_threshold" && !isOrganizationAdmin(role))
    return "not_an_admin";
  // NOTE: fazer-ai/projects#1671. Nor is one who stopped being an instance operator.
  if (row.kind === "auth_burst" && person.role !== "ADMIN")
    return "not_an_operator";
  const viewer = recipientViewer(row.userId, role, row.orgId);
  if (row.entityType === "TASK" && row.entityId !== null) {
    const visible = await prisma.task.count({
      where: { AND: [{ id: row.entityId }, taskVisibleWhere(viewer)] },
    });
    if (visible === 0) return "not_visible";
  }
  if (row.entityType === "PROJECT" && row.entityId !== null) {
    const visible = await prisma.project.count({
      where: { AND: [{ id: row.entityId }, visibleWhere(viewer)] },
    });
    if (visible === 0) return "not_visible";
  }
  return null;
}

// NOTE: the comment the push is about, checked under the row's lock (`claimForSending`): deleted, or
// for a mention, no longer naming the person.
export async function commentReason(
  tx: TransactionClient,
  row: Pick<
    DeliveryRow,
    "payload" | "kind" | "userId" | "entityType" | "entityId"
  >,
): Promise<string | { excerpt: string } | null> {
  const commentId = record(row.payload).commentId;
  if (typeof commentId !== "string" || !/^[0-9]+$/.test(commentId)) {
    return null;
  }
  const comment = await tx.comment.findFirst({
    where: { id: BigInt(commentId), deletedAt: null },
    select: {
      mentionUserIds: true,
      body: true,
      entityType: true,
      entityId: true,
    },
  });
  if (!comment) return "comment_deleted";
  // NOTE: a mention edited out of the comment before its push went out: the edit retracted the web
  // notification (comment-retraction.ts), and the push of a mention that no longer exists must not
  // go either (Codex r1 on #758).
  if (
    row.kind === "mention" &&
    !comment.mentionUserIds.some((id) => id === row.userId)
  ) {
    return "mention_removed";
  }
  // NOTE: fazer-ai/projects#1241. A comment a merge or its undo moved to another task since: its text
  // now belongs to that task's readers, so the push goes with the excerpt it was written with.
  if (
    comment.entityType !== row.entityType ||
    comment.entityId !== row.entityId
  ) {
    return null;
  }
  // NOTE: the text as it is now: an edit that corrected or redacted the comment reaches the device
  // corrected, whether or not the dispatcher has read the edit yet (Codex r8 and r9 on #758).
  return { excerpt: excerptOf(comment.body) };
}

// NOTE: marks the row as being sent (`error = 'sending'`, `sentAt` still null) after the comment's
// last check, under the row's lock. The retraction of a comment (comment-retraction.ts, `pushedOf`)
// locks the same rows in the write that deletes the comment or edits the mention out, so the two
// take turns: a retraction that comes first leaves a deleted comment or a removed mention for this
// check to see, and one that comes after sees the push as handed out and reports it (Codex r5 on
// #758). A run that dies after this mark runs again and sends again, as before.
async function claimForSending(
  row: DeliveryRow,
  now: Date,
): Promise<{ claimed: DeliveryRow } | "taken" | { skipped: string }> {
  return prisma.$transaction(async (tx) => {
    // NOTE: fazer-ai/projects#885. Nothing goes out about a hidden organization (its scheduled
    // deletion started), whenever the push was written. The organization is locked first, in the
    // hide's own order (organization, then its notifications), and `FOR KEY SHARE` waits on the
    // hide's `FOR UPDATE` without conflicting with the organization's ordinary updates, so a claim that meets the hide in flight reads it committed. No row read here is
    // no organization to send for either.
    // NOTE: fazer-ai/projects#887 (Codex r35 on #895). The suspension is read here too: a suspension
    // takes the organization's row `FOR UPDATE`, which this lock holds off until the commit, so one
    // committed while this run waits for the notification row cannot be missed.
    const [organization] = await tx.$queryRaw<
      { deletedAt: Date | null; suspended: boolean }[]
    >`
      SELECT deleted_at AS "deletedAt", suspended_at IS NOT NULL AS "suspended"
      FROM organizations
      WHERE id = ${row.orgId}
      FOR KEY SHARE
    `;
    const [locked] = await tx.$queryRaw<
      { sentAt: Date | null; payload: Prisma.JsonValue }[]
    >`
      SELECT sent_at AS "sentAt", payload FROM notifications WHERE id = ${row.id} FOR UPDATE
    `;
    if (!locked || locked.sentAt !== null) return "taken" as const;
    if (!organization || organization.deletedAt !== null) {
      await tx.notification.updateMany({
        where: { id: row.id, sentAt: null },
        data: { sentAt: now, error: "organization_deleted" },
      });
      return { skipped: "organization_deleted" };
    }
    // NOTE: fazer-ai/projects#887 (Codex r26 on #895). A suspended organization's push closes here,
    // the way the check before the claim does.
    if (organization.suspended) {
      await tx.notification.updateMany({
        where: { id: row.id, sentAt: null },
        data: { sentAt: now, error: "organization_suspended" },
      });
      return { skipped: "organization_suspended" };
    }
    const reason = await commentReason(tx, row);
    if (typeof reason === "string") {
      await tx.notification.updateMany({
        where: { id: row.id, sentAt: null },
        data: { sentAt: now, error: reason },
      });
      return { skipped: reason };
    }
    await tx.notification.updateMany({
      where: { id: row.id, sentAt: null },
      data: { error: PUSH_SENDING },
    });
    // NOTE: the payload as it is under the lock: an edit of the comment refreshes the excerpt of a
    // push not handed out yet (`refreshExcerpt`), and that is the text that goes.
    const payload =
      reason && "excerpt" in record(locked.payload)
        ? { ...record(locked.payload), excerpt: reason.excerpt }
        : locked.payload;
    return { claimed: { ...row, payload: payload as Prisma.JsonValue } };
  });
}

// NOTE: the web notification of the same event for the same person, which is what a click opens, and
// the push's `tag` when it is not about a task (one about a task shares the task's tag, as the tab
// notification of fazer-ai/projects#186 does, so the two collapse into one). A person who keeps the event on push only has none.
async function webTwinId(row: DeliveryRow): Promise<bigint | null> {
  if (!row.dedupeKey.endsWith(":PUSH")) return null;
  const twin = await prisma.notification.findUnique({
    where: { dedupeKey: `${row.dedupeKey.slice(0, -":PUSH".length)}:WEB` },
    select: { id: true },
  });
  return twin?.id ?? null;
}

export interface PushPayload {
  title: string;
  body: string;
  // NOTE: an address of the app under the organization's slug (`/<slug>/t/12`), resolved against the
  // worker's own origin: a path with no slug leads into organization 1 (docs/organizations.md, 4.3).
  url: string;
  tag: string;
  // NOTE: the event, where the tag repeats across different ones: the worker alerts again when a push
  // takes the place of another event still on screen, and stays quiet when it is the same one again.
  event?: string;
  // NOTE: the web notification a click marks read, null when the person has none.
  notificationId: string | null;
}

export function pushPayloadOf(
  row: DeliveryRow,
  webId: bigint | null,
  locale: Locale,
  slug: string | null,
): PushPayload {
  const payload = record(row.payload);
  const text = inLocale(locale, () =>
    pushText({ kind: row.kind, payload, actor: row.actor }),
  );
  const entity =
    row.entityType === "TASK" || row.entityType === "PROJECT"
      ? row.entityNumber
      : row.entityId;
  const path =
    (row.kind === "bug_report" ? bugReportPath(payload.reportId) : null) ??
    (row.kind === "bug_report_update"
      ? myBugReportPath(payload.reportId)
      : null) ??
    (row.kind === "storage_threshold" ? STORAGE_NOTICE_PATH : null) ??
    notificationPath(
      row.entityType,
      entity,
      notificationFragment(row.kind, row.entityType, payload),
    ) ??
    "/inbox";
  const url = slug ? `/${slug}${path}` : path;
  return {
    title: clip(text.title, TITLE_MAX),
    body: clip(text.body, PUSH_BODY_MAX),
    url,
    // NOTE: fazer-ai/projects#1374. One report's updates replace each other on the device, as they do in
    // the Inbox, and so do one task's notifications (fazer-ai/projects#1350). One kept on push only has
    // no Inbox row to stay in, so nothing takes its place.
    tag:
      row.kind === "bug_report_update" && typeof payload.reportId === "string"
        ? `bug-report-update-${payload.reportId}`
        : webId !== null && row.entityType === "TASK" && entity !== null
          ? taskNotificationTag(slug, entity.toString())
          : (webId ?? row.id).toString(),
    ...(row.kind === "bug_report_update"
      ? { event: row.id.toString() }
      : row.entityType === "TASK"
        ? { event: (webId ?? row.id).toString() }
        : {}),
    notificationId: webId?.toString() ?? null,
  };
}

export type DeliveryOutcome =
  { sent: number; gone: number; failed: number } | { skipped: string };

type SubscriptionRow = {
  id: bigint;
  endpoint: string;
  p256dh: string;
  auth: string;
};

export type PushSendOutcome = "sent" | "gone" | "failed" | "disabled";

// NOTE: One request to one browser's push service, and what its answer does to the subscription:
// a 2xx clears the failures, a 404 or 410 deletes it (the browser dropped it), anything else (a
// timeout included) counts toward disabling it, and the fifth in a row is `disabled`. Shared by the
// delivery job and the test push (fazer-ai/projects#1129), so both read an answer the same way.
async function sendToSubscription(
  subscription: SubscriptionRow,
  body: string,
  options: {
    push: NonNullable<typeof config.push>;
    urgency: PushSendOptions["urgency"];
    now: Date;
  },
): Promise<{ outcome: PushSendOutcome; status: number | null }> {
  const { push, urgency, now } = options;
  let status: number | null;
  try {
    status = (
      await pushTransport.send(
        {
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        },
        body,
        {
          TTL: PUSH_TTL_SECONDS,
          timeout: PUSH_REQUEST_TIMEOUT_MS,
          urgency,
          vapidDetails: {
            subject: push.subject,
            publicKey: push.publicKey,
            privateKey: push.privateKey,
          },
        },
      )
    ).statusCode;
  } catch (error) {
    status = statusOf(error);
    if (status === null) {
      logger.warn(
        { err: error, subscriptionId: subscription.id.toString() },
        "push: delivery failed",
      );
    }
  }
  if (status !== null && status >= 200 && status < 300) {
    await prisma.pushSubscription.updateMany({
      where: { id: subscription.id },
      data: { failures: 0, lastSuccessAt: now },
    });
    return { outcome: "sent", status };
  }
  if (status !== null && GONE_STATUSES.has(status)) {
    await prisma.pushSubscription.deleteMany({
      where: { id: subscription.id },
    });
    return { outcome: "gone", status };
  }
  const counted = await prisma.$queryRaw<{ disabled: boolean }[]>`
    UPDATE push_subscriptions
    SET failures = failures + 1,
        disabled_at = CASE WHEN failures + 1 >= ${PUSH_MAX_FAILURES} THEN ${now} ELSE disabled_at END
    WHERE id = ${subscription.id}
    RETURNING disabled_at IS NOT NULL AS disabled
  `;
  return { outcome: counted[0]?.disabled ? "disabled" : "failed", status };
}

export interface TestPushResult {
  outcome: PushSendOutcome;
  // NOTE: the push service's status, or null when no answer came (a timeout, a refused connection).
  status: number | null;
  userAgent: string | null;
  thisBrowser: boolean;
}

// NOTE: The path the test push opens: the screen it was sent from. Settings are the person's, not an
// organization's, so the path carries no slug.
export const TEST_PUSH_PATH = "/settings/notifications";

// NOTE: fazer-ai/projects#1129. One push to every enabled browser of the person, sent at once and
// answered with what each push service said, so a person can tell "the server did not send" from
// "this device did not show it" without anyone reading the database. It goes straight through the
// transport: a test is not an event, so it writes no notification and no job. `endpoint` is the
// calling browser's, to mark its own row in the answer.
export async function sendTestPush(
  userId: bigint,
  endpoint: string | null,
  now: Date,
): Promise<TestPushResult[]> {
  const push = config.push;
  if (!push) throw new PushChannelOffError();
  const subscriptions = await prisma.pushSubscription.findMany({
    where: { userId, disabledAt: null },
    orderBy: { id: "asc" },
  });
  return Promise.all(
    subscriptions.map(async (subscription) => {
      const locale: Locale = subscription.locale === "en" ? "en" : "pt-BR";
      const payload: PushPayload = inLocale(locale, () => ({
        title: translate("push.test.title", "Test notification"),
        body: translate(
          "push.test.body",
          "Push notifications reach this browser.",
        ),
        url: TEST_PUSH_PATH,
        // NOTE: a tag of its own per test, so a second test alerts again instead of quietly replacing
        // the first one's notification still on screen.
        tag: `push-test-${crypto.randomUUID()}`,
        notificationId: null,
      }));
      const result = await sendToSubscription(
        subscription,
        JSON.stringify(payload),
        { push, urgency: "high", now },
      );
      return {
        ...result,
        userAgent: subscription.userAgent,
        thisBrowser: endpoint !== null && subscription.endpoint === endpoint,
      };
    }),
  );
}

async function closeRow(id: bigint, now: Date, error: string | null) {
  await prisma.notification.updateMany({
    where: { id, sentAt: null },
    data: { sentAt: now, error },
  });
}

// NOTE: One attempt per subscription and no retry: a push that failed is not sent later (the
// failure counts toward disabling that browser), and the event is in the Inbox anyway. A run that
// dies between a send and the stamp runs again and sends again; the `tag` makes the browser show
// that second push in the place of the first.
export async function deliverPush(
  notificationId: bigint,
  now: Date,
): Promise<DeliveryOutcome> {
  const row = await prisma.notification.findUnique({
    where: { id: notificationId },
    select: DELIVERY_SELECT,
  });
  if (row?.channel !== "PUSH" || row.sentAt !== null) {
    return { skipped: "nothing_to_send" };
  }
  const push = config.push;
  if (!push) {
    await closeRow(row.id, now, "push_off");
    return { skipped: "push_off" };
  }
  const reason = await reasonNotToSend(row);
  if (reason) {
    await closeRow(row.id, now, reason);
    return { skipped: reason };
  }
  const claim = await claimForSending(row, now);
  if (claim === "taken") return { skipped: "nothing_to_send" };
  if ("skipped" in claim) return claim;
  const current = claim.claimed;
  const subscriptions = await prisma.pushSubscription.findMany({
    where: { userId: row.userId, disabledAt: null },
    orderBy: { id: "asc" },
  });
  if (subscriptions.length === 0) {
    await closeRow(row.id, now, "no_subscription");
    return { skipped: "no_subscription" };
  }
  const webId = await webTwinId(row);
  // NOTE: the organization's slug as it is when the push goes, never stored with the row: a slug
  // changed since the event leads to the same organization by its current name.
  const organization = await prisma.organization.findUnique({
    where: { id: row.orgId },
    select: { slug: true },
  });
  const slug = organization?.slug ?? null;
  const outcomes = await Promise.all(
    subscriptions.map(async (subscription) => {
      const locale: Locale = subscription.locale === "en" ? "en" : "pt-BR";
      const body = JSON.stringify(pushPayloadOf(current, webId, locale, slug));
      const result = await sendToSubscription(subscription, body, {
        push,
        urgency: row.kind === "reminder" ? "high" : "normal",
        now,
      });
      return result.outcome === "disabled" ? "failed" : result.outcome;
    }),
  );
  const sent = outcomes.filter((each) => each === "sent").length;
  const gone = outcomes.filter((each) => each === "gone").length;
  const failed = outcomes.filter((each) => each === "failed").length;
  await closeRow(
    row.id,
    now,
    sent > 0 ? null : gone > 0 && failed === 0 ? "gone" : "failed",
  );
  return { sent, gone, failed };
}
