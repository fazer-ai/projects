// NOTE: fazer-ai/projects#979 (docs/portability.md 3.7). The organization's export never holds anyone's
// Pessoal, so an owner or admin asks every active person of the organization, themselves included, to
// export their own: an Inbox notification and an e-mail whose link opens the export with "Meu Pessoal" chosen. The
// screen shows when the last request went out and how many of the people asked finished an export of
// their Pessoal since, a count and nothing else. A second request waits 24 hours. Scheduling the
// organization's deletion sends the same request, whatever the wait. One service for REST and MCP.

import type {
  PersonalExportRequest,
  PersonalExportRequestReason,
  Prisma,
} from "@/../generated/prisma/client";
import {
  type ClaimedJob,
  type JobContext,
  type JobResult,
  upsertJob,
} from "@/api/features/core/jobs/jobs.service";
import { formatDeletionDate } from "@/api/features/deletion/deletion.rules";
import { announceNotifications } from "@/api/features/notifications/notifications.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import type { Principal } from "@/api/lib/auth";
import { reportError } from "@/api/lib/error-reporting";
import { RequestOrganizationError } from "@/api/lib/errors";
import { inLocale, type Locale, requestLocale } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { isMailEnabled, MailDeliveryError, sendMail } from "@/api/lib/mail";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { PERSONAL_EXPORT_PATH } from "@/shared/deepLinks";
import {
  isOrganizationAdmin,
  lockOrganization,
  organizationRoleOf,
} from "@/shared/organizations";
import { personalExportRequestEmail } from "./exports.emails";

export const PERSONAL_EXPORT_REQUEST_KIND = "personal_export_request_send";
// NOTE: The wait between two requests, so the button cannot be used to flood everyone's mailbox.
export const PERSONAL_EXPORT_REQUEST_COOLDOWN_MS = 24 * 60 * 60_000;

// NOTE: One person's e-mail, its own job, so a failure retries that person alone.
export const PERSONAL_EXPORT_REQUEST_MAIL_KIND = "personal_export_request_mail";

export const personalExportRequestKey = (id: bigint) =>
  `personal-export-request:${id}`;

// NOTE: Only an owner or admin, through a credential that holds the organization's admin view (the
// same rule as the organization's export): a member, or a key without `admin`, is a 403.
export class PersonalExportRequestForbiddenError extends Error {
  constructor() {
    super("asking the members to export their Pessoal needs the admin view");
    this.name = "PersonalExportRequestForbiddenError";
  }
}

// NOTE: Nobody but whoever asks: a request that reaches nobody would only start the 24 hours.
export class PersonalExportRequestNobodyError extends Error {
  constructor() {
    super("there is no one else in the organization to ask");
    this.name = "PersonalExportRequestNobodyError";
  }
}

export class PersonalExportRequestCooldownError extends Error {
  constructor(readonly nextRequestAt: Date) {
    super("a request went out less than 24 hours ago");
    this.name = "PersonalExportRequestCooldownError";
  }
}

export function assertMayRequestPersonalExports(principal: Principal) {
  assertMayManage(principal);
}

function assertMayManage(principal: Principal) {
  if (!viewerOf(principal).isAdmin)
    throw new PersonalExportRequestForbiddenError();
}

// NOTE: The people a request reaches: the organization's active humans, whoever asked included (their
// Pessoal is out of the organization's zip too, team-lead's criterion on #982), never an agent (it has
// no Pessoal of its own).
function askedWhere(orgId: bigint): Prisma.OrganizationMemberWhereInput {
  return { orgId, user: { kind: "HUMAN", deactivatedAt: null } };
}

// NOTE: Whether a request now would reach anyone but the person sending it: asking only oneself is no
// request (`export_request_nobody`).
async function othersToAsk(db: Db, orgId: bigint, person: bigint) {
  return db.organizationMember.count({
    where: {
      orgId,
      user: { kind: "HUMAN", deactivatedAt: null, id: { not: person } },
    },
  });
}

type Db = TransactionClient | typeof prisma;

// NOTE: The newest is the last one written, by `id`: every request is written under the organization's
// lock, so the ids follow the serialized writes, while `createdAt` is the caller's clock read before the
// lock (a deletion scheduled at once with a manual request could carry the earlier time and still be the
// later write, Codex r18 on #982).
async function lastOf(db: Db, orgId: bigint) {
  return db.personalExportRequest.findFirst({
    where: { orgId },
    orderBy: { id: "desc" },
    include: {
      requestedBy: { select: { id: true, handle: true, name: true } },
    },
  });
}

// NOTE: How many of the people asked (the active humans now, whoever asked included) finished an export
// of their own Pessoal after the request: READY, or EXPIRED since, by `finished_at`. A failure or a
// cancel is not an export.
async function countsOf(db: Db, row: PersonalExportRequest) {
  const asked = await db.organizationMember.findMany({
    where: askedWhere(row.orgId),
    select: { userId: true },
  });
  const ids = asked.map((member) => member.userId);
  if (ids.length === 0) return { asked: 0, exported: 0 };
  const done = await db.export.findMany({
    where: {
      orgId: row.orgId,
      scope: "personal",
      status: { in: ["READY", "EXPIRED"] },
      finishedAt: { gte: row.createdAt },
      personId: { in: ids },
    },
    distinct: ["personId"],
    select: { personId: true },
  });
  return { asked: ids.length, exported: done.length };
}

export async function personalExportRequestState(
  db: Db,
  orgId: bigint,
  viewerId: bigint,
  now: Date = new Date(),
) {
  const [last, recipients, others] = await Promise.all([
    lastOf(db, orgId),
    db.organizationMember.count({ where: askedWhere(orgId) }),
    othersToAsk(db, orgId, viewerId),
  ]);
  const next = last
    ? new Date(last.createdAt.getTime() + PERSONAL_EXPORT_REQUEST_COOLDOWN_MS)
    : null;
  const waiting = next !== null && next > now;
  return {
    // NOTE: a request now would also need someone to reach (Codex r7 on #982).
    canRequest: !waiting && others > 0,
    nextRequestAt: waiting ? next.toISOString() : null,
    // NOTE: how many people a request sent now would reach.
    recipients,
    last: last
      ? {
          id: last.id.toString(),
          createdAt: last.createdAt.toISOString(),
          reason: last.reason,
          deletionDueAt: last.deletionDueAt?.toISOString() ?? null,
          // NOTE: who asked, while still a member; null for one the deletion sent on the operator's
          // behalf, or someone who left.
          requestedBy:
            last.requestedBy &&
            (await db.organizationMember.count({
              where: { orgId, userId: last.requestedBy.id },
            })) > 0
              ? {
                  id: last.requestedBy.id.toString(),
                  handle: last.requestedBy.handle,
                  name: last.requestedBy.name,
                }
              : null,
          ...(await countsOf(db, last)),
        }
      : null,
  };
}

export type PersonalExportRequestState = Awaited<
  ReturnType<typeof personalExportRequestState>
>;

export async function getPersonalExportRequests(
  principal: Principal,
): Promise<PersonalExportRequestState> {
  assertMayManage(principal);
  return personalExportRequestState(
    prisma,
    principal.orgId,
    principal.user.ownerId ?? principal.user.id,
  );
}

// NOTE: The row and its job, in the caller's transaction (the request's own, or the deletion's), so the
// notifications and e-mails go out only once it commits. The caller holds the organization's lock and
// `now` is a clock read under it (Codex r19 on #982): a time read before the lock could predate the
// request written just ahead, move the wait backward and count an export finished meanwhile.
export async function createPersonalExportRequest(
  tx: TransactionClient,
  input: {
    orgId: bigint;
    requestedById: bigint | null;
    reason: PersonalExportRequestReason;
    deletion?: { id: bigint; dueAt: Date } | null;
    locale: Locale;
    now: Date;
  },
): Promise<PersonalExportRequest> {
  const row = await tx.personalExportRequest.create({
    data: {
      orgId: input.orgId,
      requestedById: input.requestedById,
      reason: input.reason,
      deletionDueAt: input.deletion?.dueAt ?? null,
      deletionRequestId: input.deletion?.id ?? null,
      locale: input.locale,
      createdAt: input.now,
    },
  });
  await upsertJob(tx, {
    kind: PERSONAL_EXPORT_REQUEST_KIND,
    dedupeKey: personalExportRequestKey(row.id),
    payload: { requestId: row.id.toString() },
    runAt: input.now,
    orgId: input.orgId,
  });
  return row;
}

// NOTE: The button. The person's role and the wait are read under the organization's lock, which every
// membership change takes first: an admin demoted or removed a moment before sends nothing, and two
// admins asking at once send one request while the other gets the 409 with when the next can go.
export async function requestPersonalExports(
  principal: Principal,
  options: { client?: TransactionClient } = {},
): Promise<PersonalExportRequestState> {
  assertMayManage(principal);
  const orgId = principal.orgId;
  const person = principal.user.ownerId ?? principal.user.id;
  const run = async (tx: TransactionClient) => {
    // NOTE: the organization's lock (`lockOrganization`'s `FOR NO KEY UPDATE`, which every membership
    // change and a suspension's `FOR UPDATE` wait on), read with the states that make the fan-out drop a
    // request (`deliverable`): a suspension, the purge hiding the organization or already gone with it,
    // committed after the principal was resolved, refuses here, before the row that would start the wait
    // and then send nothing (Codex r29, r31 and r32 on #982).
    const [organization] = await tx.$queryRaw<
      { deleted: boolean; suspended: boolean }[]
    >`
      SELECT "deleted_at" IS NOT NULL AS "deleted", "suspended_at" IS NOT NULL AS "suspended"
      FROM "organizations" WHERE "id" = ${orgId} FOR NO KEY UPDATE`;
    if (!organization || organization.deleted)
      throw new RequestOrganizationError(404, "organization_not_found", orgId);
    if (organization.suspended)
      throw new RequestOrganizationError(403, "organization_suspended", orgId);
    const now = new Date();
    if (!isOrganizationAdmin(await organizationRoleOf(tx, orgId, person)))
      throw new PersonalExportRequestForbiddenError();
    const last = await lastOf(tx, orgId);
    if (last) {
      const next = new Date(
        last.createdAt.getTime() + PERSONAL_EXPORT_REQUEST_COOLDOWN_MS,
      );
      if (next > now) throw new PersonalExportRequestCooldownError(next);
    }
    if ((await othersToAsk(tx, orgId, person)) === 0)
      throw new PersonalExportRequestNobodyError();
    await createPersonalExportRequest(tx, {
      orgId,
      requestedById: person,
      reason: "manual",
      locale: requestLocale(),
      now,
    });
    return personalExportRequestState(tx, orgId, person, now);
  };
  return options.client ? run(options.client) : prisma.$transaction(run);
}

// NOTE: Whether anything of a request may still go out: the organization exists, is not hidden nor
// suspended (fazer-ai/projects#887), and a request sent by a deletion still has that deletion open,
// since one cancelled before the queue ran would announce a deletion that will not happen. `db` is the
// fan-out's transaction, under the organization's lock the cancel takes too, so a cancel either
// commits before the notices are written or waits for them and then finds them already out.
async function deliverable(row: PersonalExportRequest, db: Db = prisma) {
  const organization = await db.organization.findUnique({
    where: { id: row.orgId },
    select: { name: true, slug: true, deletedAt: true, suspendedAt: true },
  });
  // NOTE: the suspension from the same row, on the same connection: the fan-out holds the
  // organization's lock, and a second pool waited on under it could wait on someone waiting on it.
  if (!organization || organization.deletedAt || organization.suspendedAt)
    return null;
  if (row.reason === "deletion") {
    const open =
      row.deletionRequestId !== null &&
      (await db.deletionRequest.count({
        where: {
          id: row.deletionRequestId,
          canceledAt: null,
          executedAt: null,
          // NOTE: a deletion past its date is about to run: telling anyone to export before it is
          // no longer true (Codex r6 on #982).
          dueAt: { gt: new Date() },
        },
      })) > 0;
    if (!open) return null;
  }
  return organization;
}

// NOTE: The fan-out, run once per request in its organization: under the organization's lock, the
// request read again (`sent_at` set means a run already committed it, and a member who joined since is
// never reached by an old request), the Inbox rows, one e-mail job per person and the stamp, in one
// transaction, the rows and the jobs each inserted in one statement. Each e-mail is its own job, so a
// failure retries that person alone (an SMTP relay knows no idempotency key), keyed by the
// notification it goes with, an opaque id, never the person's.
export async function sendPersonalExportRequest(
  job: ClaimedJob,
): Promise<JobResult> {
  const requestId = BigInt(
    (job.payload as { requestId?: string } | null)?.requestId ?? "0",
  );
  const created = await prisma.$transaction(async (tx) => {
    const found = await tx.personalExportRequest.findUnique({
      where: { id: requestId },
      select: { orgId: true },
    });
    if (!found) return [];
    // NOTE: the lock first, then the request: two runs that overlap take turns, and the second reads
    // the stamp the first committed.
    await lockOrganization(tx, found.orgId);
    const row = await tx.personalExportRequest.findUnique({
      where: { id: requestId },
    });
    if (!row || row.sentAt) return [];
    const organization = await deliverable(row, tx);
    if (!organization) return [];
    const now = new Date();
    const people = await tx.organizationMember.findMany({
      where: askedWhere(row.orgId),
      select: { userId: true },
    });
    const payload = {
      organization: { name: organization.name },
      exportRequest: {
        reason: row.reason,
        deletionDueAt: row.deletionDueAt?.toISOString() ?? null,
      },
    };
    const inserted = await tx.notification.createManyAndReturn({
      data: people.map(({ userId }) => ({
        orgId: row.orgId,
        userId,
        channel: "WEB" as const,
        kind: "export_request" as const,
        dedupeKey: `${personalExportRequestKey(row.id)}:${userId}:WEB`,
        actorId: row.requestedById,
        payload: payload as Prisma.InputJsonValue,
        sentAt: now,
      })),
      skipDuplicates: true,
      select: { id: true, userId: true, channel: true, orgId: true },
    });
    if (isMailEnabled() && inserted.length > 0)
      await tx.job.createMany({
        data: inserted.map((notification) => ({
          kind: PERSONAL_EXPORT_REQUEST_MAIL_KIND,
          dedupeKey: `${personalExportRequestKey(row.id)}:n${notification.id}`,
          payload: {
            requestId: row.id.toString(),
            userId: notification.userId.toString(),
          },
          runAt: now,
          orgId: row.orgId,
        })),
        skipDuplicates: true,
      });
    await tx.personalExportRequest.update({
      where: { id: row.id },
      data: { recipients: people.length, sentAt: now },
    });
    return inserted;
  });
  announceNotifications(created);
  return { result: "done" };
}

// NOTE: One person's e-mail. Everything is read again at the handoff: the request still deliverable,
// the person still an active human member, their address now, and whoever asked named only while still
// a member of the organization (the anonymous message otherwise, as the deletion's e-mails do). The
// provider's key carries the request's uuid, unique across installations sharing one account.
export async function sendPersonalExportRequestMail(
  job: ClaimedJob,
  context: JobContext,
): Promise<JobResult> {
  const payload = job.payload as { requestId?: string; userId?: string } | null;
  const row = await prisma.personalExportRequest.findUnique({
    where: { id: BigInt(payload?.requestId ?? "0") },
  });
  if (!row || !isMailEnabled()) return { result: "done" };
  const organization = await deliverable(row);
  if (!organization) return { result: "done" };
  const userId = BigInt(payload?.userId ?? "0");
  const member = await prisma.organizationMember.findFirst({
    where: {
      ...askedWhere(row.orgId),
      userId,
    },
    select: { user: { select: { email: true, timezone: true } } },
  });
  if (!member?.user.email) return { result: "done" };
  const requester =
    row.requestedById === null
      ? null
      : await prisma.organizationMember.findFirst({
          where: { orgId: row.orgId, userId: row.requestedById },
          select: { user: { select: { name: true, handle: true } } },
        });
  const locale = (row.locale === "en" ? "en" : "pt-BR") as Locale;
  const message = inLocale(locale, () =>
    personalExportRequestEmail({
      organizationName: organization.name,
      requestedBy: requester
        ? requester.user.name?.trim() || `@${requester.user.handle}`
        : null,
      deletionDate: row.deletionDueAt
        ? formatDeletionDate(row.deletionDueAt, locale, member.user.timezone)
        : null,
      url: `${config.publicUrl.replace(/\/+$/, "")}/${organization.slug}${PERSONAL_EXPORT_PATH}`,
    }),
  );
  // NOTE: a run that lost its claim while it read (another replica took the job) sends nothing: an SMTP
  // relay would deliver the message twice (Codex r13 on #982).
  if (context.keepAlive && !(await context.keepAlive()))
    return { result: "done" };
  try {
    await sendMail({
      to: member.user.email,
      ...message,
      // NOTE: the person's id, not the address: the provider caps the key's length.
      idempotencyKey: `personal-export-request:${row.uuid}:${userId}`,
    });
  } catch (error) {
    // NOTE: Only what the transport says may be tried again goes back to the queue: an SMTP relay that
    // dropped the connection after DATA may have delivered.
    // NOTE: a fixed message, never the provider's, which can quote the address and would be kept in the
    // job's `last_error`.
    if (error instanceof MailDeliveryError && error.retryable)
      throw new Error(
        "personal export request: the e-mail will be tried again",
      );
    logger.warn(
      {
        kind: error instanceof Error ? error.name : typeof error,
        requestId: row.id.toString(),
      },
      "personal export request: a person's e-mail was not sent",
    );
    reportError(error, {
      route: PERSONAL_EXPORT_REQUEST_MAIL_KIND,
      lost: true,
    });
  }
  return { result: "done" };
}
