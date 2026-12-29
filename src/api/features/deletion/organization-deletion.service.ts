// NOTE: fazer-ai/projects#885 (docs/deletion.md). The scheduled deletion of an organization: an owner
// asks for it, it is due 30 days later, any owner cancels it until then, and the job of
// `organization-deletion.jobs.ts` carries it out. One service for REST and MCP, and the operator's
// half for the Admin page. Everything an owner does runs in the organization, under its row lock and
// its row-level policies; the operator's half runs in an instance transaction.

import {
  type DeletionRequest,
  type DeletionVia,
  Prisma,
} from "@/../generated/prisma/client";
import { cancelJob, upsertJob } from "@/api/features/core/jobs/jobs.service";
import {
  bucketOf,
  DELETION_REASON_MAX_LENGTH,
  deletionDueAt,
  deletionViaOf,
  deletionWarningAt,
} from "@/api/features/deletion/deletion.rules";
import { planOwnerNotices } from "@/api/features/deletion/organization-deletion.notices";
import { createPersonalExportRequest } from "@/api/features/portability/personal-export-requests";
import type { Principal } from "@/api/lib/auth";
import { instanceTransaction } from "@/api/lib/cross-org";
import { type Locale, requestLocale } from "@/api/lib/i18n";
import { isMailEnabled } from "@/api/lib/mail";
import { offsetPage, readPageSize } from "@/api/lib/offset-page";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";

import {
  DEFAULT_ORGANIZATION_ID,
  lockOrganization,
  organizationRoleOf,
} from "@/shared/organizations";
import { DELETIONS_PAGE_SIZE } from "@/shared/page-limits";

export const ORGANIZATION_DELETION_KIND = "organization_deletion";
export const ORGANIZATION_DELETION_WARNING_KIND =
  "organization_deletion_warning";

export function deletionJobKey(requestId: bigint): string {
  return `request:${requestId}`;
}

export class OrganizationDeletionError extends Error {
  constructor(
    readonly code:
      | "not_owner"
      | "unavailable"
      | "already_scheduled"
      | "not_scheduled"
      | "no_owner"
      | "confirmation_mismatch"
      | "reason_required"
      | "organization_not_found",
  ) {
    super(code);
    this.name = "OrganizationDeletionError";
  }
}

export type OrganizationDeletionView = {
  id: string;
  requestedAt: string;
  dueAt: string;
  via: DeletionVia;
  // NOTE: who asked, as the members see them; null when an operator asked on an owner's behalf (the
  // screen then says the request came through support) or the person is no longer a member.
  requestedBy: { id: string; handle: string; name: string | null } | null;
};

function personOf(principal: Principal): bigint {
  return principal.user.ownerId ?? principal.user.id;
}

const OPEN = { canceledAt: null, executedAt: null } as const;

// NOTE: why an organization cannot be deleted this way at all: with one organization the instance's
// organization is the only one, and organization 1 is the instance's in any mode (the boot revives it
// in `multi` when it has members, `default-organization.ts`), so it is never a customer's to delete.
export function deletionAvailableFor(orgId: bigint): boolean {
  return (
    config.organizationsMode === "multi" && orgId !== DEFAULT_ORGANIZATION_ID
  );
}

// NOTE: who asked is shown only while that person is still a member of the organization, the same
// predicate every other profile a member reads goes through: a person who left is nobody's to
// look up from here.
async function viewOf(
  db: Pick<TransactionClient, "organizationMember">,
  row: DeletionRequest,
): Promise<OrganizationDeletionView> {
  const requester =
    row.requestedById === null || row.orgId === null
      ? null
      : ((
          await db.organizationMember.findFirst({
            where: { orgId: row.orgId, userId: row.requestedById },
            select: {
              user: { select: { id: true, handle: true, name: true } },
            },
          })
        )?.user ?? null);
  return {
    id: row.id.toString(),
    requestedAt: row.requestedAt.toISOString(),
    dueAt: row.dueAt.toISOString(),
    via: row.requestedVia,
    requestedBy: requester
      ? {
          id: requester.id.toString(),
          handle: requester.handle,
          name: requester.name,
        }
      : null,
  };
}

// NOTE: fazer-ai/projects#1615. The page where an owner schedules it, in full: a key and an agent cannot
// schedule, so they send the person there.
export async function organizationDeletionPage(orgId: bigint) {
  const { slug } = await prisma.organization.findUniqueOrThrow({
    where: { id: orgId },
    select: { slug: true },
  });
  return `${config.publicUrl.replace(/\/$/, "")}/${slug}/settings/organization`;
}

// NOTE: what every member reads: the open request, if any, and whether this organization can be
// deleted at all (so the screen does not offer what the route refuses). `communityGrant` tells an
// owner that the community's Pro used here is freed when the deletion runs.
export async function getOrganizationDeletion(principal: Principal) {
  const orgId = principal.orgId;
  const [row, role, grant, scheduleUrl] = await Promise.all([
    prisma.deletionRequest.findFirst({
      where: { subject: "organization", orgId, ...OPEN },
    }),
    organizationRoleOf(prisma, orgId, personOf(principal)),
    prisma.orgCommunityGrant.findFirst({
      where: { orgId, endedAt: null },
      select: { orgId: true },
    }),
    organizationDeletionPage(orgId),
  ]);
  return {
    available: deletionAvailableFor(orgId),
    scheduleUrl,
    canManage: role === "owner",
    communityGrant: grant !== null,
    deletion: row ? await viewOf(prisma, row) : null,
  };
}

type Scheduled = { deletion: OrganizationDeletionView };

async function scheduleIn(
  tx: TransactionClient,
  input: {
    orgId: bigint;
    requestedById: bigint | null;
    via: DeletionVia;
    operatorId: bigint | null;
    reason: string | null;
    locale: Locale;
    now: Date;
  },
): Promise<DeletionRequest> {
  const organization = await tx.organization.findUniqueOrThrow({
    where: { id: input.orgId },
    select: { name: true, slug: true },
  });
  const dueAt = deletionDueAt(input.now);
  let row: DeletionRequest;
  try {
    row = await tx.deletionRequest.create({
      data: {
        subject: "organization",
        orgId: input.orgId,
        subjectName: organization.name,
        subjectSlug: organization.slug,
        requestedById: input.requestedById,
        requestedVia: input.via,
        operatorId: input.operatorId,
        reason: input.reason,
        locale: input.locale,
        requestedAt: input.now,
        dueAt,
      },
    });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002")
      throw new OrganizationDeletionError("already_scheduled");
    throw error;
  }
  // NOTE: the jobs belong to no organization (`org_id` null): the purge deletes every job of the
  // organization, and its own row must outlive that, as must the organization row's foreign keys.
  const payload = {
    requestId: row.id.toString(),
    orgId: input.orgId.toString(),
  };
  await upsertJob(tx, {
    kind: ORGANIZATION_DELETION_KIND,
    dedupeKey: deletionJobKey(row.id),
    payload,
    runAt: dueAt,
    orgId: null,
  });
  // NOTE: fazer-ai/projects#979. The members' Pessoal goes with the organization and its export never
  // holds it, so scheduling the deletion asks each of them to export their own, with the date, whatever
  // the wait between two requests (docs/portability.md 3.7). Its jobs belong to the organization.
  // NOTE: the request's own time is read here, under the organization's lock every caller holds, not the
  // deletion's `now` read before it (Codex r19 on #982).
  await createPersonalExportRequest(tx, {
    orgId: input.orgId,
    requestedById: input.requestedById,
    reason: "deletion",
    deletion: { id: row.id, dueAt },
    locale: input.locale,
    now: new Date(),
  });
  const warnAt = deletionWarningAt(dueAt);
  if (warnAt.getTime() > input.now.getTime())
    await upsertJob(tx, {
      kind: ORGANIZATION_DELETION_WARNING_KIND,
      dedupeKey: deletionJobKey(row.id),
      payload,
      runAt: warnAt,
      orgId: null,
    });
  await planOwnerNotices(tx, row, "scheduled", input.now);
  return row;
}

async function cancelJobsOf(tx: TransactionClient, requestId: bigint) {
  await cancelJob(tx, ORGANIZATION_DELETION_KIND, deletionJobKey(requestId));
  await cancelJob(
    tx,
    ORGANIZATION_DELETION_WARNING_KIND,
    deletionJobKey(requestId),
  );
}

function sameSlug(confirm: string, slug: string): boolean {
  return confirm.trim().toLowerCase() === slug.toLowerCase();
}

async function requireOwner(
  tx: TransactionClient,
  orgId: bigint,
  principal: Principal,
) {
  if ((await organizationRoleOf(tx, orgId, personOf(principal))) !== "owner")
    throw new OrganizationDeletionError("not_owner");
}

// NOTE: an owner asks, typing the organization's address to confirm. The role is read under the
// organization's lock, which every membership change takes first, so an owner demoted a moment
// before schedules nothing.
export async function scheduleOrganizationDeletion(
  principal: Principal,
  input: { confirm: string },
  client?: TransactionClient,
  now: Date = new Date(),
): Promise<Scheduled> {
  const orgId = principal.orgId;
  if (!deletionAvailableFor(orgId))
    throw new OrganizationDeletionError("unavailable");
  const run = async (tx: TransactionClient) => {
    await lockOrganization(tx, orgId);
    await requireOwner(tx, orgId, principal);
    const organization = await tx.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { slug: true },
    });
    if (!sameSlug(input.confirm, organization.slug))
      throw new OrganizationDeletionError("confirmation_mismatch");
    const row = await scheduleIn(tx, {
      orgId,
      requestedById: personOf(principal),
      via: deletionViaOf(principal.via),
      operatorId: null,
      reason: null,
      locale: requestLocale(),
      now,
    });
    return { deletion: await viewOf(tx, row) };
  };
  return client ? run(client) : prisma.$transaction(run);
}

// NOTE: `requestId`, when the caller names the request it saw (the settings screen does), is the
// only one cancelled: one settled and replaced while the dialog was open is a 404, never the newer.
export async function cancelOrganizationDeletion(
  principal: Principal,
  client?: TransactionClient,
  now: Date = new Date(),
  requestId?: bigint,
): Promise<void> {
  const orgId = principal.orgId;
  const run = async (tx: TransactionClient) => {
    await lockOrganization(tx, orgId);
    await requireOwner(tx, orgId, principal);
    await cancelOpenIn(tx, orgId, {
      canceledById: personOf(principal),
      via: deletionViaOf(principal.via),
      now,
      requestId,
    });
  };
  await (client ? run(client) : prisma.$transaction(run));
}

// NOTE: `requestId`, when given, is the one request to cancel (the operator picked it from the list):
// read again here, under the organization's lock, so a request settled and replaced meanwhile is not
// mistaken for the new one.
// NOTE: the bucket keys listed at the hide can be every file of the organization; nothing that only
// decides or shows a request loads them.
const LIST_OMIT = { objectKeys: true, objectsInventory: true } as const;

async function cancelOpenIn(
  tx: TransactionClient,
  orgId: bigint,
  input: {
    canceledById: bigint | null;
    via: DeletionVia;
    now: Date;
    requestId?: bigint;
  },
): Promise<void> {
  const open = await tx.deletionRequest.findFirst({
    where: {
      subject: "organization",
      orgId,
      ...OPEN,
      ...(input.requestId === undefined ? {} : { id: input.requestId }),
    },
    select: { id: true },
  });
  if (!open) throw new OrganizationDeletionError("not_scheduled");
  // NOTE: once the job started (the organization hidden, its files being deleted) there is nothing
  // left to cancel into: only the operator could still reach this, and is refused like anyone.
  const organization = await tx.organization.findUnique({
    where: { id: orgId },
    select: { deletedAt: true },
  });
  if (!organization || organization.deletedAt)
    throw new OrganizationDeletionError("not_scheduled");
  const row = await tx.deletionRequest.update({
    where: { id: open.id },
    data: {
      canceledAt: input.now,
      settledAt: input.now,
      canceledById: input.canceledById,
      canceledVia: input.via,
    },
  });
  await cancelJobsOf(tx, row.id);
  await planOwnerNotices(tx, row, "canceled", input.now);
}

// NOTE: the operator's half (`requireOperator` routes). A request received by e-mail is scheduled on
// the owner's behalf with a reason, which the record keeps with the operator's id; the operator also
// cancels. Run in an instance transaction, since the operator is no member of the organization; the
// organization's row lock is the same one an owner's request takes, so the two never race.
function operatorReason(raw: string): string {
  const reason = raw.trim();
  if (reason === "") throw new OrganizationDeletionError("reason_required");
  return reason.slice(0, DELETION_REASON_MAX_LENGTH);
}

// NOTE: what the operator confirms before scheduling: the organization an address names right now,
// by id, name and its number of members, so the dialog shows which one it is and the request names
// it by id (an address can be released and taken by another organization while the dialog is open).
export async function lookupOrganizationForOperator(slug: string) {
  return instanceTransaction(async (tx) => {
    const organization = await tx.organization.findFirst({
      where: { slug, deletedAt: null },
      select: {
        id: true,
        name: true,
        slug: true,
        _count: { select: { members: true } },
      },
    });
    if (!organization)
      throw new OrganizationDeletionError("organization_not_found");
    return {
      id: organization.id.toString(),
      name: organization.name,
      slug: organization.slug,
      members: organization._count.members,
      available: deletionAvailableFor(organization.id),
    };
  });
}

export async function scheduleOrganizationDeletionAsOperator(
  operatorId: bigint,
  target: { orgId: bigint; slug: string },
  input: { reason: string },
  now: Date = new Date(),
): Promise<{ id: string; dueAt: string }> {
  const reason = operatorReason(input.reason);
  const { slug } = target;
  const row = await instanceTransaction(async (tx) => {
    const organization = await tx.organization.findFirst({
      where: { id: target.orgId, deletedAt: null },
      select: { id: true },
    });
    if (!organization)
      throw new OrganizationDeletionError("organization_not_found");
    if (!deletionAvailableFor(organization.id))
      throw new OrganizationDeletionError("unavailable");
    await lockOrganization(tx, organization.id);
    // NOTE: the pair the operator confirmed, read under the lock: the organization by id must still
    // answer to that address, or the address now names another organization or none.
    const locked = await tx.organization.findUnique({
      where: { id: organization.id },
      select: { slug: true, deletedAt: true },
    });
    if (!locked || locked.deletedAt || locked.slug !== slug)
      throw new OrganizationDeletionError("organization_not_found");
    return scheduleIn(tx, {
      orgId: organization.id,
      requestedById: null,
      via: "operator",
      operatorId,
      reason,
      locale: requestLocale(),
      now,
    });
  });
  return { id: row.id.toString(), dueAt: row.dueAt.toISOString() };
}

// NOTE: fazer-ai/projects#1633. An organization whose only person had their account erased goes with it
// through a request due at once (`deleteOrganizationNow`). Cancelled before its purge starts, it would
// stay with nobody in it. The execution holds the organization's lock while it takes the person out.
async function ownerlessAmong(
  tx: TransactionClient,
  orgIds: bigint[],
): Promise<Set<bigint>> {
  const owners = await tx.organizationMember.findMany({
    where: { orgId: { in: orgIds }, role: "owner" },
    select: { orgId: true },
    distinct: ["orgId"],
  });
  const owned = new Set(owners.map((o) => o.orgId));
  return new Set(orgIds.filter((id) => !owned.has(id)));
}

export async function cancelOrganizationDeletionAsOperator(
  operatorId: bigint,
  requestId: bigint,
  now: Date = new Date(),
): Promise<void> {
  await instanceTransaction(async (tx) => {
    const request = await tx.deletionRequest.findUnique({
      where: { id: requestId },
      omit: LIST_OMIT,
    });
    if (
      request?.subject !== "organization" ||
      request.orgId === null ||
      request.canceledAt ||
      request.executedAt
    )
      throw new OrganizationDeletionError("not_scheduled");
    // NOTE: the purge may have deleted the organization meanwhile: that request is settled, a 404.
    const locked = await tx.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM organizations WHERE id = ${request.orgId} FOR NO KEY UPDATE`;
    if (locked.length === 0)
      throw new OrganizationDeletionError("not_scheduled");
    if ((await ownerlessAmong(tx, [request.orgId])).size > 0)
      throw new OrganizationDeletionError("no_owner");
    await cancelOpenIn(tx, request.orgId, {
      canceledById: operatorId,
      via: "operator",
      now,
      requestId,
    });
  });
}

// NOTE: the Admin page's list: every open request by due date, then the settled ones of the last 90
// days, by when they were settled, newest first, with who asked and which operator acted. One list
// paged by number (fazer-ai/projects#957, docs/pagination.md): the open ones fill the first pages and
// the settled ones follow, a page past the end answers the last one. Read through the instance
// transaction, which crosses every organization, from one snapshot, so the page chosen from the two
// counts is the one read.
const SETTLED_LISTED_DAYS = 90;
export async function listDeletionRequests(
  options: {
    page?: number;
    pageSize?: number;
    // NOTE: one subject's requests only, each tab of the Admin page with its own total and pages
    // (verifier s4 on #971); both when absent.
    subject?: "organization" | "account";
    now?: Date;
  } = {},
) {
  const now = options.now ?? new Date();
  const pageSize = readPageSize(options.pageSize, DELETIONS_PAGE_SIZE);
  return instanceTransaction(
    async (tx) => {
      const since = new Date(now.getTime() - SETTLED_LISTED_DAYS * 86_400_000);
      // NOTE: an account's requests too (fazer-ai/projects#944), the person's own and the ones an
      // operator scheduled on their behalf.
      const bySubject = options.subject ? { subject: options.subject } : {};
      const openWhere = { ...OPEN, ...bySubject };
      const settledWhere = {
        ...bySubject,
        settledAt: { not: null },
        // NOTE: the 90 days count for what is finished; a deletion whose files are still being
        // deleted stays listed however old, until the bucket confirms.
        OR: [
          { settledAt: { gte: since } },
          { executedAt: { not: null }, objectsDeletedAt: null },
        ],
      };
      let openCount = 0;
      const page = await offsetPage({
        page: options.page,
        pageSize,
        count: async () => {
          const [opened, settled] = await Promise.all([
            tx.deletionRequest.count({ where: openWhere }),
            tx.deletionRequest.count({ where: settledWhere }),
          ]);
          openCount = opened;
          return opened + settled;
        },
        read: async ({ skip, take }) => {
          const open =
            skip < openCount
              ? await tx.deletionRequest.findMany({
                  where: openWhere,
                  orderBy: [{ dueAt: "asc" }, { id: "asc" }],
                  skip,
                  take,
                  omit: LIST_OMIT,
                })
              : [];
          const settledTake = take - open.length;
          const settled =
            settledTake > 0
              ? await tx.deletionRequest.findMany({
                  where: settledWhere,
                  orderBy: [{ settledAt: "desc" }, { id: "desc" }],
                  skip: Math.max(0, skip - openCount),
                  take: settledTake,
                  omit: LIST_OMIT,
                })
              : [];
          return [...open, ...settled];
        },
      });
      const rows = page.items;
      const open = rows.filter((row) => row.settledAt === null);
      const organizations = new Map(
        (
          await tx.organization.findMany({
            where: {
              id: {
                in: open.flatMap((r) => (r.orgId === null ? [] : [r.orgId])),
              },
            },
            select: { id: true, name: true, slug: true, deletedAt: true },
          })
        ).map((o) => [o.id, o]),
      );
      // NOTE: an open request whose organization is hidden is being carried out: nobody can cancel it
      // any more, so the list says so instead of offering a cancel that answers 404.
      const hidden = new Set(
        [...organizations.values()]
          .filter((o) => o.deletedAt !== null)
          .map((o) => o.id),
      );
      const ownerless = await ownerlessAmong(tx, [...organizations.keys()]);
      // NOTE: fazer-ai/projects#1612. In the 30 days the organization can change its name and address,
      // and another can take the old address: an open request names it as it is now, and keeps the
      // snapshot in `requestedAs` when they differ. A settled one is a record and stays as asked.
      const namesOf = (r: (typeof rows)[number]) => {
        const asked = { name: r.subjectName, slug: r.subjectSlug };
        const current =
          r.settledAt === null && r.orgId !== null
            ? organizations.get(r.orgId)
            : undefined;
        if (!current) return { ...asked, requestedAs: null };
        const { name, slug } = current;
        const same = name === asked.name && slug === asked.slug;
        return { name, slug, requestedAs: same ? null : asked };
      };
      const ids = [
        ...new Set(
          rows.flatMap((r) =>
            [r.userId, r.requestedById, r.operatorId, r.canceledById].filter(
              (id): id is bigint => id !== null,
            ),
          ),
        ),
      ];
      const people = new Map(
        (
          await tx.user.findMany({
            where: { id: { in: ids } },
            select: { id: true, handle: true, name: true },
          })
        ).map((u) => [u.id, u]),
      );
      const person = (id: bigint | null) => {
        if (id === null) return null;
        const found = people.get(id);
        return found
          ? { id: id.toString(), handle: found.handle, name: found.name }
          : { id: id.toString(), handle: null, name: null };
      };
      // NOTE: the purge of a request bound to a bucket other than the one configured now waits
      // (`deleteKeysFrom`); the list names both, so the operator can point the configuration back.
      const bucketNow = bucketOf(config.attachments);
      const bucketChanged = (r: (typeof rows)[number], deleting: boolean) =>
        r.objectsBucket !== null &&
        bucketNow !== null &&
        r.objectsBucket !== bucketNow &&
        (deleting || (r.executedAt !== null && r.objectsDeletedAt === null))
          ? { stored: r.objectsBucket, current: bucketNow }
          : null;
      const data = rows.map((r) => ({
        id: r.id.toString(),
        subject: r.subject,
        orgId: r.orgId?.toString() ?? null,
        // NOTE: the account an account's request is about, by its id; once carried out the person's
        // row is gone and only the id is left (`handle` and `name` null), as the record keeps it.
        account: r.subject === "account" ? person(r.userId) : null,
        ...namesOf(r),
        status: r.executedAt
          ? ("executed" as const)
          : r.canceledAt
            ? ("canceled" as const)
            : r.orgId !== null &&
                (hidden.has(r.orgId) || ownerless.has(r.orgId))
              ? ("deleting" as const)
              : ("scheduled" as const),
        via: r.requestedVia,
        requestedBy: person(r.requestedById),
        operator: person(r.operatorId),
        reason: r.reason,
        requestedAt: r.requestedAt.toISOString(),
        dueAt: r.dueAt.toISOString(),
        canceledAt: r.canceledAt?.toISOString() ?? null,
        canceledBy: person(r.canceledById),
        canceledVia: r.canceledVia,
        executedAt: r.executedAt?.toISOString() ?? null,
        objectsPending: r.executedAt !== null && r.objectsDeletedAt === null,
        objectsBucketChanged: bucketChanged(
          r,
          !r.executedAt &&
            !r.canceledAt &&
            r.orgId !== null &&
            hidden.has(r.orgId),
        ),
      }));
      // NOTE: Codex r1 on #965. Whether the owners, or the person, are e-mailed at all: the page tells the
      // operator to answer them directly when this instance sends no e-mail.
      return {
        data,
        total: page.total,
        page: page.page,
        pageSize: page.pageSize,
        totalPages: page.totalPages,
        mailEnabled: isMailEnabled(),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
