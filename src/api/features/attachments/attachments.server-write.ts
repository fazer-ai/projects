import type { S3Client } from "bun";
import type { PrismaClient } from "@/../generated/prisma/client";
import { newStorageKey } from "@/api/features/attachments/attachments.bucket";
import {
  ATTACHMENT_SELECT,
  AttachmentRuleError,
  type AttachmentView,
  activityMeta,
  type Declared,
  SERVER_WRITE_WINDOW_MS,
  type StagedWrite,
  serializeRow,
} from "@/api/features/attachments/attachments.model";
import {
  type ActorVia,
  activityData,
  type RecordActivityInput,
} from "@/api/features/core/activity/activity.data";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: fazer-ai/projects#210. The writes the server makes itself, taking the database client and
// the bucket client as arguments: no Prisma singleton, no app config, no side effect on import. The
// service runs them with the app's clients (the inline MCP upload), and a CLI can run them with its
// own, built from DATABASE_URL and the ATTACHMENTS_S3_* variables, without the app's secrets.

export interface FinishHooks {
  // NOTE: How the activity is written; by default, the row `activity.data.ts` builds, created in the
  // same transaction. The service passes `recordActivity`, which also holds activities for a batch.
  record?: (tx: TransactionClient, input: RecordActivityInput) => Promise<void>;
  announce?: (tx: TransactionClient) => Promise<void>;
  // NOTE: fazer-ai/projects#694. The organization's storage quota, checked under its row lock before
  // the row turns READY. Passed in (the service passes `holdStorageRoom`) rather than imported: the
  // quota reads the plan, the plan reads `@/config`, and this file must stay free of it for the
  // standalone CLIs (tests/scripts/cli-app-independence.test.ts).
  holdRoom?: (
    tx: TransactionClient,
    orgId: bigint,
    bytes: number,
  ) => Promise<void>;
}

// NOTE: A file the server writes itself (an inline MCP upload), Codex r1 and r2 on #234.
// Two rules hold it: no object exists in the bucket without a committed row the sweep will act on,
// and no bucket I/O happens inside an interactive transaction. So this runs with NO transaction open:
// the PENDING staging row commits on its own (one statement), then the object goes up. The caller
// then opens its own short transaction for `finishStaged`. A rollback there, a crash or a failed
// write leaves the staging row, which the sweep removes with its object as an abandoned upload.
// NOTE: The write may only START before the row's `writableUntil`, which the sweep waits out before it
// takes the row, as in `freezeUpload`: a staging INSERT whose answer came late, or a process suspended
// past the window, would otherwise write an object after its row was swept (Codex r23 on #234).
export async function stageAndWrite(
  db: PrismaClient,
  s3: S3Client,
  taskId: bigint,
  file: Declared,
  bytes: Uint8Array,
  // NOTE: fazer-ai/projects#947. The import's writer stages with the file's external key, so the
  // staging row of an attempt that died is found by it and cleared before the next attempt; a found
  // key on a PENDING row is not a stored file (`finishStaged` sets the key again when it publishes).
  origin: {
    uploadedById: bigint | null;
    via: ActorVia;
    orgId: bigint;
    externalSource?: string;
    externalId?: string;
  },
  now: () => number = Date.now,
): Promise<StagedWrite> {
  const writableUntil = new Date(now() + SERVER_WRITE_WINDOW_MS);
  const staged = await db.attachment.create({
    data: {
      taskId,
      uploadTaskId: taskId,
      orgId: origin.orgId,
      uploadedById: origin.uploadedById,
      uploadedVia: origin.via,
      ...(origin.externalId === undefined
        ? {}
        : {
            externalSource: origin.externalSource ?? null,
            externalId: origin.externalId,
          }),
      storageKey: newStorageKey(),
      ...file,
      writableUntil,
    },
    select: { id: true, storageKey: true },
  });
  if (now() >= writableUntil.getTime()) {
    throw new AttachmentRuleError("stale_write");
  }
  await s3.write(staged.storageKey, bytes, { type: file.contentType });
  return { id: staged.id, taskId };
}

// NOTE: fazer-ai/projects#1317. A PENDING file is published only on the task its upload began on: one a
// merge or its undo carried to another task (with another audience) is refused, and the caller
// starts again on the task it is on now. The merge and the undo refuse a task with an upload in
// flight, so this is the second barrier. A row written without `upload_task_id` is not checked.
export async function assertUploadStayed(
  tx: TransactionClient,
  id: bigint,
): Promise<void> {
  const [row] = await tx.$queryRaw<
    Array<{ taskId: bigint; uploadTaskId: bigint | null }>
  >`SELECT "task_id" AS "taskId", "upload_task_id" AS "uploadTaskId" FROM "attachments" WHERE "id" = ${id}`;
  if (row && row.uploadTaskId !== null && row.uploadTaskId !== row.taskId)
    throw new AttachmentRuleError("task_changed");
}

export async function finishStaged(
  tx: TransactionClient,
  staged: StagedWrite,
  task: { id: bigint; projectId: bigint },
  origin: {
    uploadedById: bigint | null;
    via: ActorVia;
    orgId: bigint;
    externalSource: string | null;
    externalId: string | null;
    createdAt?: Date;
    // NOTE: fazer-ai/projects#947 (docs/portability.md 4.6 and 5.4). The restore entry, for the
    // import's writer alone: the file comes back as the archive holds it, under the comment it was
    // posted with, removed when it was removed (its 7 days to restore counted from that date, as the
    // sweep counts them), and with its own stamps. The caller has checked the task is one its run
    // resolved, in the trash or not: nothing here reads whether the task is visible or open.
    restore?: {
      commentId: bigint | null;
      completedAt: Date | null;
      deletedAt: Date | null;
      updatedAt: Date;
    };
  },
  hooks: FinishHooks = {},
): Promise<AttachmentView> {
  // NOTE: fazer-ai/projects#694. A file the server writes itself is held to the organization's
  // storage like an upload's complete, under the same lock.
  if (hooks.holdRoom) {
    const [pending] = await tx.$queryRaw<Array<{ size: number }>>`
      SELECT size FROM attachments WHERE id = ${staged.id}
    `;
    if (pending) await hooks.holdRoom(tx, origin.orgId, pending.size);
  }
  await assertUploadStayed(tx, staged.id);
  // NOTE: Only a staging row still PENDING and not swept; otherwise the write is refused and the
  // caller's transaction rolls back, leaving whatever is left to the sweep.
  const { count } = await tx.attachment.updateMany({
    where: { id: staged.id, status: "PENDING", deletedAt: null },
    data: {
      status: "READY",
      completedAt: origin.restore?.completedAt ?? new Date(),
      externalSource: origin.externalSource,
      externalId: origin.externalId,
      ...(origin.createdAt ? { createdAt: origin.createdAt } : {}),
      ...(origin.restore
        ? {
            commentId: origin.restore.commentId,
            deletedAt: origin.restore.deletedAt,
            updatedAt: origin.restore.updatedAt,
          }
        : {}),
    },
  });
  if (count !== 1) throw new AttachmentRuleError("not_uploaded");
  const row = await tx.attachment.findUniqueOrThrow({
    where: { id: staged.id },
    select: ATTACHMENT_SELECT,
  });
  await hooks.announce?.(tx);
  const record =
    hooks.record ??
    (async (client: TransactionClient, input: RecordActivityInput) => {
      await client.activity.create({ data: activityData(input) as never });
    });
  await record(tx, {
    entityType: "TASK",
    entityId: task.id,
    orgId: origin.orgId,
    actorId: origin.uploadedById,
    actorVia: origin.via,
    action: "task.attachment_added",
    meta: {
      ...activityMeta(row),
      ...(origin.externalId ? { source: origin.externalSource } : {}),
    },
  });
  return serializeRow(row, tx);
}
