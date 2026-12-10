import type { Prisma } from "@/../generated/prisma/client";
import { currentOrgContext, runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import systemPrisma from "@/api/lib/system-prisma";
import { lockTimeoutFor } from "@/api/lib/transaction-start";

// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.3). For the sweeps a job runs over
// every organization and a request also runs over its own (the reviews' sweep after a write, the
// purge): the scan reads in the caller's organization when there is one, and across all of them,
// through the system client, when there is none. Whatever the sweep then does to one row runs in
// that row's organization (`inOrganizationOf`), under row-level security like a request.
export function scanClient(): typeof prisma {
  return currentOrgContext()?.orgId != null ? prisma : systemPrisma;
}

export function inOrganizationOf<T>(orgId: bigint, fn: () => T): T {
  const context = currentOrgContext();
  if (context?.orgId === orgId) return fn();
  return runInOrganization(orgId, null, fn);
}

// NOTE: The instance's own work, which no one organization owns: the operator's routes
// (`requireOperator`: the MCP tokens, the job queue's retry) and an identity operation that reaches
// every organization's rows (an agent's deactivation revoking its grants everywhere). One transaction
// through the system client, so it sees and changes every organization's rows at once.
// Its lock waits are bounded like the app client's (`lockTimeoutFor`, fazer-ai/projects#769): the
// system client's own `lock_timeout` is the connection's, longer than the transaction lives, so a
// row held elsewhere would expire the transaction (a 500) instead of cutting the wait (a 503).
export function instanceTransaction<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  // NOTE: fazer-ai/projects#887. A read that must see one snapshot across its statements asks for
  // `RepeatableRead` (Codex r14 on #895).
  // NOTE: fazer-ai/projects#943. `timeout` for the one long write of the instance, an account's
  // erasure (Codex r1 on #962).
  options: {
    isolationLevel?: Prisma.TransactionIsolationLevel;
    maxWait?: number;
    timeout?: number;
    // NOTE: fazer-ai/projects#985. A read with a budget of its own (`SNAPSHOT_READ_LIMITS`) waits on a
    // lock as long as that budget allows, as the app client derives it (Codex r11 on #996). The
    // writes keep the default wait whatever their `timeout`.
    lockWaitsFromTimeout?: boolean;
  } = {},
): Promise<T> {
  const { lockWaitsFromTimeout, ...transactionOptions } = options;
  const lockTimeoutMs = lockTimeoutFor(
    lockWaitsFromTimeout ? options.timeout : undefined,
  );
  return systemPrisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`;
    return fn(tx);
  }, transactionOptions);
}
