import { Prisma } from "@/../generated/prisma/client";
import { closeOrganizationSockets } from "@/api/features/realtime/realtime.service";
import { instanceTransaction } from "@/api/lib/cross-org";
import { translate } from "@/api/lib/i18n";
import { lockPerson } from "@/api/lib/lock-person";
import { offsetPage, readPageSize } from "@/api/lib/offset-page";
import { DEFAULT_ORGANIZATION_ID } from "@/shared/organizations";
import { ORGANIZATIONS_PAGE_SIZE } from "@/shared/page-limits";
import { escapeLikePattern } from "@/shared/user-lookup";

// NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). The instance operator's view of the
// organizations and the suspension: the list with its search, suspending with an internal reason and
// reactivating. Every edition carries it (docs/editions.md, section 4: not a Cloud feature, a
// self-hosted operator suspends too). Through the instance's own transaction (`instanceTransaction`),
// since the operator's session acts in one organization and row-level security would show only that
// one, and since `operator_audit` admits no app-role row at all.

export { ORGANIZATIONS_PAGE_SIZE } from "@/shared/page-limits";
export { SUSPENSION_REASON_MAX_LENGTH as SUSPENSION_REASON_MAX } from "@/shared/text-limits";

export type SuspensionErrorCode =
  | "organization_not_found"
  | "default_organization"
  | "already_suspended"
  | "not_suspended"
  | "reason_required";

// NOTE: what a suspension or a reactivation refuses, read by the REST routes and the MCP tools alike
// so both answer the same status: 404 for no such organization (a deleted one included), 409 for
// organization 1 and for a state that already holds, 422 for a blank reason.
// NOTE: the sentence of each refusal, shared by REST and the MCP tools, translated in the request's
// language (Codex r23 on #895).
export function suspensionRefusalMessage(
  code: OrganizationSuspensionError["code"],
): string {
  return {
    organization_not_found: translate(
      "errors.organizationNotFound",
      "Organization not found",
    ),
    default_organization: translate(
      "errors.suspendDefaultOrganization",
      "The default organization for this instance cannot be suspended",
    ),
    already_suspended: translate(
      "errors.organizationAlreadySuspended",
      "This organization is already suspended",
    ),
    not_suspended: translate(
      "errors.organizationNotSuspended",
      "This organization is not suspended",
    ),
    reason_required: translate(
      "errors.suspensionReasonRequired",
      "Enter a reason for suspending the organization",
    ),
  }[code];
}

export class OrganizationSuspensionError extends Error {
  constructor(readonly code: SuspensionErrorCode) {
    super(code);
    this.name = "OrganizationSuspensionError";
  }

  get status(): 404 | 409 | 422 {
    if (this.code === "organization_not_found") return 404;
    if (this.code === "reason_required") return 422;
    return 409;
  }
}

// NOTE: what acted for the operator, kept in the record's `payload` (Codex r3 on #895): the web session,
// or an agent's key through MCP, so two keys of the operator and the browser stay told apart.
export type SuspensionActor =
  | { via: "WEB" }
  | {
      via: "MCP";
      agentId: bigint;
      keyId: bigint | null;
      oauthClientId: bigint | null;
    };

function payloadOf(actor: SuspensionActor) {
  return actor.via === "WEB"
    ? { via: "WEB" }
    : {
        via: "MCP",
        agentId: actor.agentId.toString(),
        keyId: actor.keyId?.toString() ?? null,
        // NOTE: fazer-ai/projects#1372. Only on a record made through an OAuth grant.
        ...(actor.oauthClientId === null
          ? {}
          : { oauthClientId: actor.oauthClientId.toString() }),
      };
}

export type AdminOrganization = {
  id: string;
  slug: string;
  name: string;
  createdAt: Date;
  members: number;
  suspension: {
    at: Date;
    reason: string | null;
    by: { id: string; name: string | null; email: string | null } | null;
  } | null;
};

// NOTE: the organizations that were not deleted, newest first, `search` matching the name or the slug
// in any case (`contains` is ILIKE with no ESCAPE clause, hence `escapeLikePattern`). A suspended one
// carries who suspended it, when and why, from its latest `organization.suspended` record. A page at
// a time by number (fazer-ai/projects#957, docs/pagination.md): a page past the end answers the last.
export async function listOrganizations(
  options: { page?: number; pageSize?: number; search?: string } = {},
) {
  const term = options.search?.trim();
  const where: Prisma.OrganizationWhereInput = {
    deletedAt: null,
    ...(term
      ? {
          OR: [
            {
              name: {
                contains: escapeLikePattern(term),
                mode: "insensitive" as const,
              },
            },
            {
              slug: {
                contains: escapeLikePattern(term),
                mode: "insensitive" as const,
              },
            },
          ],
        }
      : {}),
  };
  const pageSize = readPageSize(options.pageSize, ORGANIZATIONS_PAGE_SIZE);
  return instanceTransaction(
    async (tx) => {
      const page = await offsetPage({
        page: options.page,
        pageSize,
        count: () => tx.organization.count({ where }),
        read: (window) =>
          tx.organization.findMany({
            where,
            select: {
              id: true,
              slug: true,
              name: true,
              createdAt: true,
              suspendedAt: true,
              _count: { select: { members: true } },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            ...window,
          }),
      });
      const rows = page.items;
      const suspendedIds = rows
        .filter((row) => row.suspendedAt !== null)
        .map((row) => row.id);
      // NOTE: only the latest suspension of each organization on the page, chosen by the database, so
      // the work stays the page's whatever the history holds (Codex r1 on #895).
      const records = suspendedIds.length
        ? await tx.$queryRaw<
            Array<{ orgId: bigint; operatorId: bigint; reason: string | null }>
          >`SELECT DISTINCT ON ("org_id") "org_id" AS "orgId", "operator_id" AS "operatorId", "reason"
          FROM "operator_audit"
          WHERE "org_id" IN (${Prisma.join(suspendedIds)}) AND "action" = 'organization.suspended'
          ORDER BY "org_id", "id" DESC`
        : [];
      const latest = new Map(records.map((record) => [record.orgId, record]));
      const operators = new Map(
        (
          await tx.user.findMany({
            where: {
              id: { in: [...new Set(records.map((r) => r.operatorId))] },
            },
            select: { id: true, name: true, email: true },
          })
        ).map((user) => [user.id, user]),
      );
      const organizations: AdminOrganization[] = rows.map((row) => {
        const record = latest.get(row.id);
        const operator = record ? operators.get(record.operatorId) : undefined;
        return {
          id: row.id.toString(),
          slug: row.slug,
          name: row.name,
          createdAt: row.createdAt,
          members: row._count.members,
          suspension: row.suspendedAt
            ? {
                at: row.suspendedAt,
                reason: record?.reason ?? null,
                by: operator
                  ? {
                      id: operator.id.toString(),
                      name: operator.name,
                      email: operator.email,
                    }
                  : null,
              }
            : null,
        };
      });
      return {
        organizations,
        total: page.total,
        page: page.page,
        pageSize: page.pageSize,
        totalPages: page.totalPages,
      };
    },
    {
      // NOTE: the page, its count and each row's latest suspension record from one snapshot, so a
      // reactivation and a second suspension between two reads never pair one suspension's time with
      // another's operator and reason (Codex r14 on #895).
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    },
  );
}

type InstanceClient = Parameters<Parameters<typeof instanceTransaction>[0]>[0];

// NOTE: fazer-ai/projects#1675. The two writes below take the operator's row before it (`lockPerson`):
// `operator_audit` has no foreign key, so one that outlived the account's erasure would record its id.

// NOTE: the organization's row, locked to the commit, so a suspension and a reactivation of one
// organization run one after the other and each reads the state the other left.
async function lockedOrganization(tx: InstanceClient, orgId: bigint) {
  const [row] = await tx.$queryRaw<
    Array<{ id: bigint; suspended: boolean }>
  >`SELECT "id", "suspended_at" IS NOT NULL AS "suspended" FROM "organizations"
    WHERE "id" = ${orgId} AND "deleted_at" IS NULL FOR UPDATE`;
  if (!row) throw new OrganizationSuspensionError("organization_not_found");
  return row;
}

// NOTE: suspends the organization and records who, when and why, in the caller's transaction of the
// system client: the Admin page's own (`suspendOrganization`) or the MCP idempotency ledger's, so the
// write commits with its replayable answer (Codex r1 on #895). Nothing else changes: no key is
// revoked, no grant ended, no row deleted, so a reactivation gives every credential back as it was.
// Organization 1 is refused: it is the instance's own, the one every person is born in with one
// organization, and the operator's way back. The caller closes the sockets after the commit
// (`closeOrganizationSockets`).
export async function suspendOrganizationIn(
  tx: InstanceClient,
  orgId: bigint,
  operatorId: bigint,
  reason: string,
  actor: SuspensionActor,
) {
  const why = reason.trim();
  if (why === "") throw new OrganizationSuspensionError("reason_required");
  // NOTE: before the lock, since nothing makes organization 1 eligible: a lock wait there could only
  // end in a 503 instead of the 409 (Codex r21 on #895).
  if (orgId === DEFAULT_ORGANIZATION_ID)
    throw new OrganizationSuspensionError("default_organization");
  await lockPerson(tx, operatorId);
  const row = await lockedOrganization(tx, orgId);
  if (row.suspended) throw new OrganizationSuspensionError("already_suspended");
  const now = new Date();
  await tx.organization.update({
    where: { id: orgId },
    data: { suspendedAt: now },
  });
  await tx.operatorAudit.create({
    data: {
      operatorId,
      orgId,
      action: "organization.suspended",
      reason: why,
      payload: payloadOf(actor),
      // NOTE: the instant taken after the lock, as `suspendedAt`, not the transaction's start, so the
      // history never dates an action before the one it waited for (Codex r29 on #895).
      createdAt: now,
    },
  });
  return { id: orgId.toString(), suspendedAt: now };
}

export async function suspendOrganization(
  orgId: bigint,
  operatorId: bigint,
  reason: string,
) {
  const result = await instanceTransaction((tx) =>
    suspendOrganizationIn(tx, orgId, operatorId, reason, { via: "WEB" }),
  );
  closeOrganizationSockets(orgId);
  return result;
}

// NOTE: lifts the suspension and records who lifted it and when, in the caller's transaction (as
// `suspendOrganizationIn`). Every credential works again on its next request, since nothing was
// revoked.
export async function reactivateOrganizationIn(
  tx: InstanceClient,
  orgId: bigint,
  operatorId: bigint,
  actor: SuspensionActor,
) {
  await lockPerson(tx, operatorId);
  const row = await lockedOrganization(tx, orgId);
  if (!row.suspended) throw new OrganizationSuspensionError("not_suspended");
  const now = new Date();
  await tx.organization.update({
    where: { id: orgId },
    data: { suspendedAt: null },
  });
  await tx.operatorAudit.create({
    data: {
      operatorId,
      orgId,
      action: "organization.reactivated",
      payload: payloadOf(actor),
      createdAt: now,
    },
  });
  return { id: orgId.toString(), suspendedAt: null };
}

export function reactivateOrganization(orgId: bigint, operatorId: bigint) {
  return instanceTransaction((tx) =>
    reactivateOrganizationIn(tx, orgId, operatorId, { via: "WEB" }),
  );
}
