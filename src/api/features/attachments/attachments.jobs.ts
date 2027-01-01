import { Prisma } from "@/../generated/prisma/client";
import { deleteObject } from "@/api/features/attachments/attachments.storage";
import {
  createJobIfAbsent,
  type JobHandler,
  type Planner,
  registerJobHandler,
  registerPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
// NOTE: fazer-ai/projects#648. The sweep is a maintenance pass over every organization's rows and
// objects, which owns no business rule of any of them: through the system client.
import prisma from "@/api/lib/system-prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";

// NOTE: fazer-ai/projects#210. Deleting means deleting: the sweep takes out of the bucket every file
// nobody may have any more:
// - a PENDING upload older than an hour (its PUT URL died minutes after it was handed out), which
//   includes a server write whose transaction rolled back (`stageAndWrite`);
// - a removed attachment past the 7-day retention, the window in which a removal can be undone;
// - every file of a task whose row is gone (a purge). A task in the trash keeps its files, its
//   project deleted or not: deleting a project trashes its tasks, which stay restorable for 30 days
//   and take their files only when they are purged (fazer-ai/projects#387).
// One invariant shapes it (Codex r1 and r2 on #234): no object can exist in the bucket without a row a
// future sweep will act on, and no bucket I/O happens inside an interactive transaction. So:
// 1. A row is due only once its key can no longer be written by a URL or a server write that has not
//    STARTED yet (`writable_until` plus the clock margin).
// 2. One statement turns due rows into tombstones (`swept_at`, `deleted_at`, the external id
//    cleared), which every read and write already ignores. Then, with no transaction open, every
//    tombstone whose first delete has not returned yet (`object_deleted_at` null) has its key deleted
//    and is stamped, so a failed delete or a crash after the tombstone committed is retried on the
//    next pass, not a day later (Codex r3 on #234).
// 3. A PUT that started before its URL expired may still be streaming then, since the bucket checks
//    the expiry when a request starts, not when its body ends. So the tombstone stays a day
//    (`TOMBSTONE_MS`), the key is deleted once more, and only then is the row dropped.
// 4. A browser or agent upload has two keys (Codex r8 on #234): the PUT writes `upload_key` and complete
//    copies it to `storage_key`, which is what is served. Every delete above takes both. A READY
//    file's upload key is deleted the same way, on its own: once no URL can write it
//    (`writable_until` plus the margin, final once READY since no URL is signed after that), retried
//    every pass until it returned (`upload_deleted_at`), then once more a day later before the column
//    is cleared.
// 5. Complete writes each attempt to its own key, listed in `attachment_attempts` before the write,
//    and publishing one takes it off that list (Codex r9 on #234). Every attempt still listed past
//    its deadline (`writable_until` plus the margin) is a key nobody serves: the same two deletes, a
//    day apart, and then its row goes.
// A delete the bucket refuses leaves its tombstone, and the next pass tries again. Like the
// notifications dispatcher it is ONE job that reschedules itself, so only one replica sweeps at a
// time and the queue hands it back after a crash.

export const ATTACHMENTS_SWEEP_KIND = "attachments_sweep";
export const SWEEP_DEDUPE_KEY = "sweep";
export const SWEEP_INTERVAL_MS = 5 * 60_000;
export const PENDING_TTL_MS = 60 * 60_000;
export const RETENTION_MS = 7 * 24 * 60 * 60_000;
// NOTE: How long a PUT that started before its URL expired may still be streaming when the first
// delete runs. A file is at most 100 MB by default; a day is far past any upload that is still alive.
export const TOMBSTONE_MS = 24 * 60 * 60_000;
// NOTE: Rows per pass and phase; whatever is left waits for the next pass, five minutes later.
export const SWEEP_LIMIT = 500;

// NOTE: The bucket's clock and ours may disagree; a PUT URL is honoured until the BUCKET says it
// expired, so the sweep waits this much past `writable_until` too.
export const CLOCK_SKEW_MS = 5 * 60_000;

function dueSql(now: Date): Prisma.Sql {
  const pendingBefore = new Date(now.getTime() - PENDING_TTL_MS);
  const removedBefore = new Date(now.getTime() - RETENTION_MS);
  const writableBefore = new Date(now.getTime() - CLOCK_SKEW_MS);
  return Prisma.sql`(
    a.swept_at IS NULL
    AND (a.writable_until IS NULL OR a.writable_until < ${writableBefore})
    AND (
      (a.status = 'PENDING' AND a.created_at < ${pendingBefore})
      OR (a.deleted_at IS NOT NULL AND a.deleted_at < ${removedBefore})
      OR NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = a.task_id)
    )
  )`;
}

// NOTE: fazer-ai/projects#1317. A PENDING upload the sweep would take (`dueSql`'s first branch): past
// the hour, and no URL or server write can start on its keys any more. It can never finish, so a write
// that would otherwise wait for it (a task merge or its undo, `uploads_pending`) turns it into a
// tombstone itself, in its own transaction, as phase 1 does: database only, keys kept, so the sweep
// deletes them on a later pass, or once the bucket is configured again on an installation that
// turned attachments off, where the sweep does not run. A row locked by a publish still in flight is
// skipped (`SKIP LOCKED`): a publish locks the file before the task, and waiting here, under the task's
// lock, would deadlock with it.
export function abandonedUploadSql(now: Date): Prisma.Sql {
  const pendingBefore = new Date(now.getTime() - PENDING_TTL_MS);
  const writableBefore = new Date(now.getTime() - CLOCK_SKEW_MS);
  return Prisma.sql`(
    a.swept_at IS NULL AND a.deleted_at IS NULL AND a.status = 'PENDING'
    AND a.created_at < ${pendingBefore}
    AND (a.writable_until IS NULL OR a.writable_until < ${writableBefore})
  )`;
}

export async function tombstoneAbandonedUploads(
  tx: TransactionClient,
  scope: Prisma.Sql,
  now: Date,
): Promise<number> {
  const abandoned = abandonedUploadSql(now);
  return tx.$executeRaw`
    WITH picked AS MATERIALIZED (
      SELECT a.id AS picked_id FROM attachments a WHERE ${scope} AND ${abandoned}
      ORDER BY a.id
      FOR UPDATE OF a SKIP LOCKED
    )
    UPDATE attachments a
    SET swept_at = ${now},
        deleted_at = ${now},
        external_source = NULL,
        external_id = NULL
    FROM picked
    WHERE a.id = picked.picked_id AND ${abandoned}
  `;
}

async function deleteKey(
  id: bigint,
  ...keys: Array<string | null>
): Promise<boolean> {
  try {
    for (const key of keys) {
      if (key !== null) await deleteObject(key);
    }
    return true;
  } catch (error) {
    logger.warn(
      { err: error, attachmentId: id.toString() },
      "attachments: could not delete an object; the next sweep tries again",
    );
    return false;
  }
}

export async function sweepAttachments(options: { now?: Date } = {}): Promise<{
  swept: number;
  forgotten: number;
  failed: number;
}> {
  if (!config.attachments) return { swept: 0, forgotten: 0, failed: 0 };
  const now = options.now ?? new Date();
  let failed = 0;

  // NOTE: Phase 1. The row lock taken here serializes with `uploadFor`'s conditional UPDATE: either
  // that UPDATE committed first and this statement re-reads the new `writable_until` (and skips the
  // row), or the row is a tombstone first and no URL is signed for it. The selection is a MATERIALIZED
  // CTE, like `claimBatch`'s: as `WHERE id IN (SELECT ... LIMIT ... SKIP LOCKED)` the planner may run
  // the subquery once per outer row, each run skipping what the last one locked, and one pass would
  // take the whole backlog under its locks instead of SWEEP_LIMIT rows (Codex r14 on #234).
  const due = await prisma.$executeRaw`
    WITH picked AS MATERIALIZED (
      SELECT a.id AS picked_id FROM attachments a WHERE ${dueSql(now)}
      ORDER BY a.id LIMIT ${SWEEP_LIMIT}
      FOR UPDATE OF a SKIP LOCKED
    )
    UPDATE attachments a
    SET swept_at = ${now},
        deleted_at = COALESCE(a.deleted_at, ${now}),
        external_source = NULL,
        external_id = NULL
    FROM picked
    WHERE a.id = picked.picked_id AND ${dueSql(now)}
  `;
  // NOTE: The first delete, for the tombstones just made and for any whose delete did not return on
  // an earlier pass. Stamped only after the bucket answered, so a failure is retried next pass.
  const pending = await prisma.$queryRaw<
    Array<{ id: bigint; storage_key: string; upload_key: string | null }>
  >`
    SELECT a.id, a.storage_key, a.upload_key FROM attachments a
    WHERE a.swept_at IS NOT NULL AND a.object_deleted_at IS NULL
    ORDER BY a.id LIMIT ${SWEEP_LIMIT}
  `;
  for (const row of pending) {
    if (!(await deleteKey(row.id, row.storage_key, row.upload_key))) {
      failed++;
      continue;
    }
    await prisma.$executeRaw`
      UPDATE attachments SET object_deleted_at = ${now}
      WHERE id = ${row.id} AND object_deleted_at IS NULL
    `;
  }

  // NOTE: Phase 2. The key once more, now that no PUT can still be streaming, and then the row.
  const settled = await prisma.$queryRaw<
    Array<{ id: bigint; storage_key: string; upload_key: string | null }>
  >`
    SELECT a.id, a.storage_key, a.upload_key FROM attachments a
    WHERE a.swept_at < ${new Date(now.getTime() - TOMBSTONE_MS)}
    ORDER BY a.id LIMIT ${SWEEP_LIMIT}
  `;
  let forgotten = 0;
  for (const row of settled) {
    if (!(await deleteKey(row.id, row.storage_key, row.upload_key))) {
      failed++;
      continue;
    }
    forgotten += await prisma.$executeRaw`
      DELETE FROM attachments WHERE id = ${row.id} AND swept_at IS NOT NULL
    `;
  }

  // NOTE: The upload key of a file that stays: its first delete once no URL can write it, then the
  // second a day later, and only then is it forgotten.
  const writableBefore = new Date(now.getTime() - CLOCK_SKEW_MS);
  const uploads = await prisma.$queryRaw<
    Array<{ id: bigint; upload_key: string; first: boolean }>
  >`
    SELECT a.id, a.upload_key, a.upload_deleted_at IS NULL AS first
    FROM attachments a
    WHERE a.swept_at IS NULL AND a.status = 'READY' AND a.upload_key IS NOT NULL
      AND (a.writable_until IS NULL OR a.writable_until < ${writableBefore})
      AND (
        a.upload_deleted_at IS NULL
        OR a.upload_deleted_at < ${new Date(now.getTime() - TOMBSTONE_MS)}
      )
    ORDER BY a.id LIMIT ${SWEEP_LIMIT}
  `;
  for (const row of uploads) {
    if (!(await deleteKey(row.id, row.upload_key))) {
      failed++;
      continue;
    }
    if (row.first) {
      await prisma.$executeRaw`
        UPDATE attachments SET upload_deleted_at = ${now}
        WHERE id = ${row.id} AND upload_deleted_at IS NULL
      `;
    } else {
      await prisma.$executeRaw`
        UPDATE attachments SET upload_key = NULL
        WHERE id = ${row.id} AND upload_key = ${row.upload_key}
      `;
    }
  }

  // NOTE: Unpublished attempts. Taken in one statement first, under the row lock a publish also
  // needs, so a publish either committed before (and the row is gone) or is refused after.
  await prisma.$executeRaw`
    WITH picked AS MATERIALIZED (
      SELECT o.id AS picked_id FROM attachment_attempts o
      WHERE o.swept_at IS NULL AND o.writable_until < ${writableBefore}
      ORDER BY o.id LIMIT ${SWEEP_LIMIT}
      FOR UPDATE OF o SKIP LOCKED
    )
    UPDATE attachment_attempts o SET swept_at = ${now}
    FROM picked
    WHERE o.id = picked.picked_id AND o.swept_at IS NULL
  `;
  const attempts = await prisma.$queryRaw<
    Array<{ id: bigint; attachment_id: bigint; key: string; first: boolean }>
  >`
    SELECT o.id, o.attachment_id, o.key, o.object_deleted_at IS NULL AS first
    FROM attachment_attempts o
    WHERE o.swept_at IS NOT NULL AND (
      o.object_deleted_at IS NULL
      OR o.object_deleted_at < ${new Date(now.getTime() - TOMBSTONE_MS)}
    )
    ORDER BY o.id LIMIT ${SWEEP_LIMIT}
  `;
  for (const row of attempts) {
    if (!(await deleteKey(row.attachment_id, row.key))) {
      failed++;
      continue;
    }
    if (row.first) {
      await prisma.$executeRaw`
        UPDATE attachment_attempts SET object_deleted_at = ${now}
        WHERE id = ${row.id} AND object_deleted_at IS NULL
      `;
    } else {
      forgotten += await prisma.$executeRaw`
        DELETE FROM attachment_attempts WHERE id = ${row.id}
      `;
    }
  }
  return { swept: due, forgotten, failed };
}

const planSweep: Planner = async ({ tx, now }) =>
  config.attachments &&
  (await createJobIfAbsent(tx, {
    kind: ATTACHMENTS_SWEEP_KIND,
    dedupeKey: SWEEP_DEDUPE_KEY,
    runAt: now,
  }))
    ? 1
    : 0;

const runSweep: JobHandler = async (_job, { now }) => {
  try {
    const { swept, forgotten, failed } = await sweepAttachments({ now });
    if (swept + forgotten + failed > 0) {
      logger.info({ swept, forgotten, failed }, "attachments: swept");
    }
  } catch (error) {
    logger.error({ err: error }, "attachments: sweep pass failed");
    reportError(error, { route: "attachments sweep" });
  }
  return {
    result: "reschedule",
    runAt: new Date(now.getTime() + SWEEP_INTERVAL_MS),
  };
};

// NOTE: fazer-ai/projects#694 (docs/saas.md, section 3.3). The nightly recount of each organization's
// `storage_bytes` from its attachments, which repairs whatever drift the trigger could not see (a
// restore from a backup, a row edited by hand). One transaction per organization, its row locked
// before the sum: a complete holds the same lock while its trigger adds its bytes, so the sum never
// misses a file that committed while it was being taken. It only writes the counter: nothing is
// deleted, whatever the result.
export const STORAGE_RECOUNT_KIND = "storage_recount";
export const STORAGE_RECOUNT_DEDUPE_KEY = "recount";
export const STORAGE_RECOUNT_INTERVAL_MS = 24 * 60 * 60_000;

export async function recountStorage(): Promise<{ corrected: number }> {
  const orgs = await prisma.$queryRaw<Array<{ id: bigint }>>`
    SELECT id FROM organizations ORDER BY id
  `;
  let corrected = 0;
  for (const { id } of orgs) {
    corrected += await prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<Array<{ used: bigint }>>`
        SELECT storage_bytes AS used FROM organizations WHERE id = ${id} FOR UPDATE
      `;
      if (!locked) return 0;
      const [sum] = await tx.$queryRaw<Array<{ total: bigint }>>`
        SELECT COALESCE(sum(size), 0)::bigint AS total FROM attachments
        WHERE org_id = ${id} AND status = 'READY' AND object_deleted_at IS NULL
      `;
      const total = sum?.total ?? 0n;
      if (total === locked.used) return 0;
      await tx.$executeRaw`
        UPDATE organizations SET storage_bytes = ${total} WHERE id = ${id}
      `;
      logger.warn(
        {
          orgId: id.toString(),
          from: locked.used.toString(),
          to: total.toString(),
        },
        "attachments: storage counter corrected",
      );
      return 1;
    });
  }
  return { corrected };
}

const planRecount: Planner = async ({ tx, now }) =>
  config.attachments &&
  (await createJobIfAbsent(tx, {
    kind: STORAGE_RECOUNT_KIND,
    dedupeKey: STORAGE_RECOUNT_DEDUPE_KEY,
    runAt: now,
  }))
    ? 1
    : 0;

const runRecount: JobHandler = async (_job, { now }) => {
  try {
    await recountStorage();
  } catch (error) {
    logger.error({ err: error }, "attachments: storage recount failed");
    reportError(error, { route: "storage recount" });
  }
  return {
    result: "reschedule",
    runAt: new Date(now.getTime() + STORAGE_RECOUNT_INTERVAL_MS),
  };
};

export function registerAttachmentJobs(): void {
  registerJobHandler(ATTACHMENTS_SWEEP_KIND, runSweep);
  registerPlanner(planSweep);
  registerJobHandler(STORAGE_RECOUNT_KIND, runRecount);
  registerPlanner(planRecount);
}
