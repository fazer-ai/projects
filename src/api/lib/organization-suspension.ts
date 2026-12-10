import type { Prisma } from "@/../generated/prisma/client";
import {
  RequestOrganizationError,
  ServiceUnavailableError,
} from "@/api/lib/errors";
import systemPrisma from "@/api/lib/system-prisma";

// NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). Whether the instance operator has
// the organization suspended, read on every request once its credential names the organization: a
// session, a key or an OAuth token, on REST, MCP and the socket alike. Through the system client
// because a key and an OAuth token act as an AGENT, which the `organizations` read policy does not
// count as a member, and the answer has to be the same for every credential. One read of a row by its
// primary key, re-read on every call like a deactivation, so a suspension and a reactivation act on the
// next request with no cache to wait for.
export async function isOrganizationSuspended(orgId: bigint): Promise<boolean> {
  const row = await systemPrisma.organization.findUnique({
    where: { id: orgId },
    select: { suspendedAt: true },
  });
  // NOTE: Codex r17 and r18 on #895. Fail closed, but not as a suspension: a row this client cannot see
  // (a system pool left on the app role, which row-level security hides everything from) refuses the
  // request with a retryable 503, never the suspension's 403, which would make the page drop its
  // offline copy. Every caller asks about an organization the principal already resolved.
  if (row === null)
    throw new ServiceUnavailableError(
      "The organization's suspension could not be read",
    );
  return row.suspendedAt != null;
}

// NOTE: fazer-ai/projects#887. Which of these organizations are suspended, in one read, for the
// socket sweep of each process.
export async function suspendedAmong(orgIds: bigint[]): Promise<bigint[]> {
  if (orgIds.length === 0) return [];
  const rows = await systemPrisma.organization.findMany({
    where: { id: { in: orgIds }, suspendedAt: { not: null } },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

// NOTE: the refusal every door answers: 403 `organization_suspended`, with the code on the
// `X-Organization-Error` header too (`handleApiError`), which is how the page learns it from any answer.
export async function refuseSuspendedOrganization(
  orgId: bigint,
): Promise<void> {
  if (await isOrganizationSuspended(orgId))
    throw new RequestOrganizationError(403, "organization_suspended", orgId);
}

// NOTE: fazer-ai/projects#887. The same refusal, read under the organization's row in the caller's
// transaction, which a suspension locks too (`FOR KEY SHARE`, which the suspension's `FOR UPDATE` waits
// on and ordinary organization writes, such as the task and project counters' `FOR NO KEY UPDATE`, do
// not, Codex r13 on #895): a suspension that commits after an early check rolls back
// whatever this transaction was about to issue (an OAuth code, an approval), instead of leaving it to
// come back on reactivation (Codex r6 on #895).
export async function refuseSuspendedOrganizationLocked(
  tx: Prisma.TransactionClient,
  orgId: bigint,
): Promise<void> {
  if (await organizationSuspendedLocked(tx, orgId))
    throw new RequestOrganizationError(403, "organization_suspended", orgId);
}

// NOTE: the same read as a yes or no, for a caller that records the refusal instead of answering one
// (the push claim, Codex r26 on #895).
export async function organizationSuspendedLocked(
  tx: Prisma.TransactionClient,
  orgId: bigint,
): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ suspended: boolean }[]>`
    SELECT "suspended_at" IS NOT NULL AS "suspended" FROM "organizations"
    WHERE "id" = ${orgId} FOR KEY SHARE`;
  return row?.suspended === true;
}
