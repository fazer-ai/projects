import {
  createJobIfAbsent,
  type JobHandler,
  registerJobHandler,
  upsertJob,
} from "@/api/features/core/jobs/jobs.service";
import { ACTIVE_USER_WHERE } from "@/api/features/core/principals/active-user";
import {
  announceNotifications,
  createNotifications,
} from "@/api/features/notifications/notifications.service";
import { entitlementsOf } from "@/api/features/plans/plans";
import { inBackground } from "@/api/lib/background";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import {
  STORAGE_CRITICAL_PERCENT,
  STORAGE_THRESHOLDS,
  type StorageThreshold,
  storageStillTold,
  storageThresholdOf,
} from "@/shared/storage-thresholds";

// The notice that an organization's storage is filling up (fazer-ai/projects#843, docs/attachments.md,
// "The notice before it is full"). The step that turns a file READY holds the organization's row
// (`holdStorageRoom`), so it knows the use before and after the file: it moves the mark
// `organizations.storage_noticed_percent` and, when a threshold was reached, creates the job that writes
// the notifications, all in the file's transaction. A file that rolls back tells nothing.

export const STORAGE_NOTICE_KIND = "storage_notice";
export const STORAGE_REFUSED_KIND = "storage_refused";

interface Crossing {
  threshold: StorageThreshold;
  usedBytes: bigint;
  allowedBytes: bigint;
}

async function tell(
  tx: TransactionClient,
  orgId: bigint,
  { threshold, usedBytes, allowedBytes }: Crossing,
): Promise<void> {
  const now = new Date();
  await createJobIfAbsent(tx, {
    kind: STORAGE_NOTICE_KIND,
    dedupeKey: `storage:${orgId}:${threshold}:${now.getTime()}`,
    payload: {
      threshold,
      usedBytes: usedBytes.toString(),
      allowedBytes: allowedBytes.toString(),
      // NOTE: fazer-ai/projects#1577. Under the organization's row lock, so it orders two crossings
      // whose jobs run at the same time; the notifications' ids do not.
      crossedAt: now.toISOString(),
    },
    runAt: now,
    orgId,
  });
}

// NOTE: under the organization's row lock, taken by the caller. `before` is the use without the file,
// so a fall since the last one counts; `after` is with it. Only the highest threshold reached is told.
export async function noteStorageUse(
  tx: TransactionClient,
  orgId: bigint,
  use: { told: number; before: bigint; after: bigint; allowed: bigint },
): Promise<void> {
  const still = storageStillTold(use.told, use.before, use.allowed);
  const reached = storageThresholdOf(use.after, use.allowed);
  const mark = reached > still ? reached : still;
  if (mark !== use.told)
    await tx.organization.update({
      where: { id: orgId },
      data: { storageNoticedPercent: mark },
      select: { id: true },
    });
  if (reached > still && reached !== 0)
    await tell(tx, orgId, {
      threshold: reached,
      usedBytes: use.after,
      allowedBytes: use.allowed,
    });
}

// NOTE: a file refused with the use at 95% or more: in practice the organization is full, so it is
// told as 100%. The refusal rolls its transaction back, so this is a job of its own, on a connection
// of its own and never awaited by the refusal, and the job looks at the use again under the lock.
export function noteStorageRefusal(
  orgId: bigint,
  use: { told: number; used: bigint; allowed: bigint },
): void {
  if (use.told >= 100) return;
  if (storageThresholdOf(use.used, use.allowed) < STORAGE_CRITICAL_PERCENT)
    return;
  inBackground(async () => {
    try {
      await runInOrganization(orgId, null, () =>
        upsertJob({
          kind: STORAGE_REFUSED_KIND,
          dedupeKey: `storage_refused:${orgId}`,
          payload: {},
          runAt: new Date(),
          orgId,
        }),
      );
    } catch (error) {
      logger.error({ error, orgId: orgId.toString() }, "Storage notice lost");
      reportError(error, { route: "storage notice", lost: true });
    }
  });
}

const runRefused: JobHandler = async (job) => {
  const orgId = job.orgId ?? null;
  if (orgId === null) return { result: "done" };
  await runInOrganization(orgId, null, () =>
    prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ used: bigint; told: number }>>`
        SELECT storage_bytes AS used, storage_noticed_percent AS told
        FROM organizations WHERE id = ${orgId} FOR NO KEY UPDATE
      `;
      const { storageBytes: allowed } = await entitlementsOf(orgId, tx);
      if (!row || allowed === null) return;
      if (storageStillTold(row.told, row.used, allowed) === 100) return;
      if (storageThresholdOf(row.used, allowed) < STORAGE_CRITICAL_PERCENT)
        return;
      await tx.organization.update({
        where: { id: orgId },
        data: { storageNoticedPercent: 100 },
        select: { id: true },
      });
      await tell(tx, orgId, {
        threshold: 100,
        usedBytes: row.used,
        allowedBytes: allowed,
      });
    }),
  );
  return { result: "done" };
};

const runNotice: JobHandler = async (job, { now }) => {
  const orgId = job.orgId ?? null;
  const payload = job.payload as Record<string, unknown> | null;
  const threshold = STORAGE_THRESHOLDS.find((t) => t === payload?.threshold);
  if (orgId === null || threshold === undefined) return { result: "done" };
  // NOTE: idempotent: each row's dedupe key names the job and the person.
  const created = await runInOrganization(orgId, null, () =>
    prisma.$transaction(async (tx) => {
      const people = await tx.organizationMember.findMany({
        where: {
          orgId,
          role: { in: ["owner", "admin"] },
          // NOTE: only people are members, by a constraint of the table: no agent is told.
          user: ACTIVE_USER_WHERE,
          organization: { deletedAt: null },
        },
        select: { userId: true },
        orderBy: { userId: "asc" },
      });
      return createNotifications(
        tx,
        people.map(({ userId }) => ({
          userId,
          kind: "storage_threshold" as const,
          dedupeBase: `${job.dedupeKey}:${userId}`,
          orgId,
          actorId: null,
          activityId: null,
          entityType: null,
          entityId: null,
          payload: {
            storage: {
              threshold,
              usedBytes: Number(payload?.usedBytes ?? 0),
              allowedBytes: Number(payload?.allowedBytes ?? 0),
              crossedAt: payload?.crossedAt ?? null,
            },
          },
        })),
        now,
      );
    }),
  );
  announceNotifications(created);
  return { result: "done" };
};

export function registerStorageNoticeJobs(): void {
  registerJobHandler(STORAGE_NOTICE_KIND, runNotice);
  registerJobHandler(STORAGE_REFUSED_KIND, runRefused);
}
