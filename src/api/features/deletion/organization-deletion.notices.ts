// NOTE: fazer-ai/projects#1579 (docs/deletion.md, "E-mails"). The owners' e-mails about a scheduled
// deletion, one job per owner. "Scheduled" and "cancelled" are planned in the transaction of the
// change, so the e-mail exists exactly when the change does and outlives the process that wrote it. The
// warning is planned by its own job (`organization-deletion.jobs.ts`), for the owners a first try did
// not reach. The job names the request, the notice and the owner, and reads everything else when it
// runs: what is no longer true by then is dropped, never sent.

import type { DeletionRequest } from "@/../generated/prisma/client";
import {
  createJobIfAbsent,
  type JobHandler,
} from "@/api/features/core/jobs/jobs.service";
import {
  organizationDeletionCanceledEmail,
  organizationDeletionScheduledEmail,
  organizationDeletionWarningEmail,
} from "@/api/features/deletion/deletion.emails";
import { formatDeletionDate } from "@/api/features/deletion/deletion.rules";
import { reportError } from "@/api/lib/error-reporting";
import { inLocale, type Locale, translate } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { isMailEnabled, MailDeliveryError, sendMail } from "@/api/lib/mail";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { cancelDeletionPath, EXPORT_PATH } from "@/shared/deepLinks";

export const ORGANIZATION_DELETION_NOTICE_KIND = "organization_deletion_notice";
export const DELETION_NOTICE_RETRY_MS = 15 * 60_000;
// NOTE: "scheduled" and the warning are tried while the request is open. A cancellation has no end of
// its own, so it stops being news after this long.
export const DELETION_CANCELED_NOTICE_MS = 3 * 24 * 60 * 60_000;

const NOTICES = ["scheduled", "canceled", "warning"] as const;
export type OwnerNotice = (typeof NOTICES)[number];

const ACTIVE_OWNER = {
  role: "owner",
  user: { deactivatedAt: null, kind: "HUMAN", email: { not: null } },
} as const;

export async function activeOwnerIds(
  client: Pick<TransactionClient, "organizationMember">,
  orgId: bigint,
): Promise<bigint[]> {
  const owners = await client.organizationMember.findMany({
    where: { orgId, ...ACTIVE_OWNER },
    select: { userId: true },
    orderBy: { userId: "asc" },
  });
  return owners.map((owner) => owner.userId);
}

// NOTE: like the request's other jobs, these belong to no organization (`org_id` null).
export async function planOwnerNotices(
  tx: TransactionClient,
  row: Pick<DeletionRequest, "id" | "orgId">,
  notice: OwnerNotice,
  runAt: Date,
  ownerIds?: bigint[],
): Promise<void> {
  if (!isMailEnabled() || row.orgId === null) return;
  for (const ownerId of ownerIds ?? (await activeOwnerIds(tx, row.orgId)))
    await createJobIfAbsent(tx, {
      kind: ORGANIZATION_DELETION_NOTICE_KIND,
      dedupeKey: `request:${row.id}:${notice}:${ownerId}`,
      payload: {
        requestId: row.id.toString(),
        orgId: row.orgId.toString(),
        notice,
        ownerId: ownerId.toString(),
      },
      runAt,
      orgId: null,
    });
}

// NOTE: who acted, named only while still a member of the organization (the same rule the settings
// view follows); one who left meanwhile is "former", never their current name. Null is the support.
async function displayName(
  orgId: bigint,
  actorId: bigint | null,
): Promise<{ name: string } | { former: true } | null> {
  if (actorId === null) return null;
  const member = await prisma.organizationMember.findFirst({
    where: { orgId, userId: actorId },
    select: { user: { select: { name: true, handle: true } } },
  });
  return member
    ? { name: member.user.name ?? `@${member.user.handle}` }
    : { former: true };
}

// NOTE: is this still true? "Scheduled" and the warning speak of a request that is open and not due; a
// cancellation, of the last thing that happened: after a newer request, open or not, that one's own
// e-mails say what holds now.
async function stillHolds(
  row: Pick<
    DeletionRequest,
    "id" | "orgId" | "canceledAt" | "executedAt" | "dueAt"
  >,
  notice: OwnerNotice,
  now: Date,
): Promise<boolean> {
  if (row.executedAt) return false;
  if (notice !== "canceled") return !row.canceledAt && row.dueAt > now;
  if (
    !row.canceledAt ||
    now.getTime() - row.canceledAt.getTime() > DELETION_CANCELED_NOTICE_MS
  )
    return false;
  const newer = await prisma.deletionRequest.findFirst({
    where: {
      subject: "organization",
      orgId: row.orgId,
      id: { gt: row.id },
    },
    select: { id: true },
  });
  return newer === null;
}

// NOTE: one owner's e-mail, from what is true right now. `dropped`: there is nothing to tell this
// person any more. `retry`: the message provably never reached the provider, so another try cannot
// repeat it. `lost`: refused for good, or it may have been delivered, and is not tried again.
export async function sendOwnerNotice(
  input: {
    requestId: bigint;
    orgId: bigint;
    notice: OwnerNotice;
    ownerId: bigint;
  },
  now: Date,
): Promise<"sent" | "dropped" | "lost" | "retry"> {
  const { orgId, notice } = input;
  if (!isMailEnabled()) return "dropped";
  const prepared = await runInOrganization(orgId, null, async () => {
    const [row, owner, organization] = await Promise.all([
      prisma.deletionRequest.findFirst({
        where: { id: input.requestId, subject: "organization", orgId },
        omit: { objectKeys: true, objectsInventory: true },
      }),
      prisma.organizationMember.findFirst({
        where: { orgId, userId: input.ownerId, ...ACTIVE_OWNER },
        select: { user: { select: { email: true, timezone: true } } },
      }),
      prisma.organization.findUnique({
        where: { id: orgId },
        select: { slug: true, name: true, deletedAt: true },
      }),
    ]);
    if (!row || !owner || !organization || organization.deletedAt) return null;
    if (!(await stillHolds(row, notice, now))) return null;
    const actor =
      notice === "scheduled"
        ? await displayName(orgId, row.requestedById)
        : notice === "canceled" && row.canceledVia !== "operator"
          ? await displayName(orgId, row.canceledById)
          : null;
    return { row, owner: owner.user, organization, actor };
  });
  if (!prepared) return "dropped";
  const { row, owner, organization, actor } = prepared;
  const locale = (row.locale === "en" ? "en" : "pt-BR") as Locale;
  const home = `${config.publicUrl.replace(/\/$/, "")}/${organization.slug}`;
  // NOTE: fazer-ai/projects#1597. While it can still be cancelled, the e-mail leads to the cancel of the
  // request it speaks of, and to the export.
  const open = {
    cancelUrl: `${home}${cancelDeletionPath(row.id)}`,
    exportUrl: `${home}${EXPORT_PATH}`,
  };
  const message = inLocale(locale, () => {
    const base = {
      // NOTE: the organization's name and address now, not the ones on the record: a rename during the
      // 30 days leaves no alias behind, so the old address would lead nowhere (or to someone else's).
      organizationName: organization.name,
      dueDate: formatDeletionDate(row.dueAt, locale, owner.timezone),
    };
    const named =
      actor === null
        ? translate("email.organizationDeletion.support", "The support team")
        : "former" in actor
          ? translate(
              "email.organizationDeletion.formerOwner",
              "An owner who has since left the organization",
            )
          : actor.name;
    if (notice === "scheduled")
      return organizationDeletionScheduledEmail({
        ...base,
        ...open,
        requestedBy: named,
      });
    if (notice === "canceled")
      return organizationDeletionCanceledEmail({
        ...base,
        url: `${home}/settings/organization`,
        canceledBy: named,
      });
    return organizationDeletionWarningEmail({ ...base, ...open });
  });
  try {
    await sendMail({
      to: owner.email as string,
      ...message,
      // NOTE: the owner's id, not the address: the provider caps the key's length, and an address can
      // be up to 254 characters.
      idempotencyKey: `organization-deletion:${row.id}:${notice}:${input.ownerId}`,
    });
    return "sent";
  } catch (error) {
    const retry = error instanceof MailDeliveryError && error.retryable;
    logger.warn(
      { ...safeMailError(error), requestId: row.id.toString(), notice },
      retry
        ? "organization deletion: an owner's e-mail was not sent, and is tried again"
        : "organization deletion: an owner's e-mail was not sent",
    );
    if (retry) return "retry";
    reportError(error, {
      route: ORGANIZATION_DELETION_NOTICE_KIND,
      lost: true,
    });
    return "lost";
  }
}

// NOTE: what a failure says without the address: a provider's or relay's message can echo the
// recipient, so only the error's kind and status go to the log.
function safeMailError(error: unknown): Record<string, unknown> {
  const value = error as {
    name?: unknown;
    status?: unknown;
    retryable?: unknown;
    code?: unknown;
  } | null;
  return {
    errorName: typeof value?.name === "string" ? value.name : typeof error,
    errorStatus: typeof value?.status === "number" ? value.status : undefined,
    errorCode: typeof value?.code === "string" ? value.code : undefined,
    retryable:
      typeof value?.retryable === "boolean" ? value.retryable : undefined,
  };
}

function noticePayloadOf(
  payload: unknown,
): Parameters<typeof sendOwnerNotice>[0] | null {
  const value = payload as Record<string, unknown> | null;
  const notice = NOTICES.find((known) => known === value?.notice);
  const ids = [value?.requestId, value?.orgId, value?.ownerId];
  if (!notice || !ids.every((id) => /^\d+$/.test(String(id)))) return null;
  const [requestId, orgId, ownerId] = ids.map((id) => BigInt(String(id))) as [
    bigint,
    bigint,
    bigint,
  ];
  return { requestId, orgId, notice, ownerId };
}

// NOTE: a relay that is down is not a failure of the job, which would spend its attempts: it comes back
// until the e-mail goes out or stops being true. Anything else that throws (the database) is the
// queue's to retry.
export const runOwnerNotice: JobHandler = async (job, { now }) => {
  const input = noticePayloadOf(job.payload);
  if (!input) return { result: "fail", error: "bad payload" };
  return (await sendOwnerNotice(input, now)) === "retry"
    ? {
        result: "reschedule",
        runAt: new Date(now.getTime() + DELETION_NOTICE_RETRY_MS),
      }
    : { result: "done" };
};
