import { Prisma } from "@/../generated/prisma/client";
import {
  ATTACHMENT_SELECT,
  type AttachmentDeclaration,
  AttachmentNotFoundError,
  type AttachmentRow,
  AttachmentRuleError,
  AttachmentTooLargeError,
  type AttachmentView,
  activityMeta,
  declared as declaredWithin,
  SERVER_WRITE_WINDOW_MS,
  type StagedWrite,
  serializeRow,
  serializeRows,
} from "@/api/features/attachments/attachments.model";
import {
  assertStorageRoom,
  holdStorageRoom,
} from "@/api/features/attachments/attachments.quota";
import {
  base64DecodedSize,
  decodeTextPreview,
  dispositionFor,
  mediaTypeOf,
  normalizeContentType,
  previewKindOf,
  TEXT_PREVIEW_KINDS,
  TEXT_PREVIEW_MAX_BYTES,
} from "@/api/features/attachments/attachments.rules";
import {
  assertUploadStayed,
  finishStaged,
  stageAndWrite,
} from "@/api/features/attachments/attachments.server-write";
import {
  attachmentSettings,
  bucketClient,
  newStorageKey,
  newUploadKey,
  presignDownload,
  presignUpload,
  readHashed,
  readPrefix,
  statObject,
  writeObject,
} from "@/api/features/attachments/attachments.storage";
import { recordActivity } from "@/api/features/core/activity/activity.service";
import {
  type ProjectViewer,
  privacySql,
  privacyWhere,
} from "@/api/features/tasks/projects/projects.service";
import {
  isTaskVisible,
  requireVisibleTask,
  type TaskActor,
  type TaskChange,
  TaskNotFoundError,
  taskVisibleWhere,
  withAudiences,
} from "@/api/features/tasks/tasks/tasks.service";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";

export {
  type AttachmentDeclaration,
  AttachmentNotFoundError,
  type AttachmentRule,
  AttachmentRuleError,
  AttachmentTooLargeError,
  type AttachmentView,
  attachmentAppUrl,
  SERVER_WRITE_WINDOW_MS,
  type StagedWrite,
  StorageQuotaError,
} from "@/api/features/attachments/attachments.model";

// NOTE: Against the configured limit: a file over it is refused before anything is written or signed.
const declared = (input: AttachmentDeclaration) =>
  declaredWithin(input, attachmentSettings().maxBytes);

// NOTE: fazer-ai/projects#210, docs/attachments.md. An attachment has no visibility of its own: it is
// visible exactly when its task is (`taskVisibleWhere`), so a task the reader cannot see, or one in
// the trash, makes every route of its files a 404, the same 404 as a file that never existed. The
// bytes never pass through the app on the way up: the uploader declares the file, gets a PUT signed
// for that key, length, type and hash, sends it straight to the bucket and completes, which checks
// the object against the row. A PENDING row is nobody's file until it completes; the sweep removes
// it and its object after an hour (`attachments.jobs.ts`).

// NOTE: Whether privacy alone hides the task from this viewer, the trash aside: the reauthorization
// every write runs before the idempotency ledger, replays included, for the credential asking now
// (see `authorizeTasks`), so the replay of a removal still gets the 200 it recorded.
export async function authorizeAttachmentTask(
  viewer: ProjectViewer,
  taskId: bigint,
): Promise<void> {
  attachmentSettings();
  const visible = await prisma.task.count({
    where: { id: taskId, project: privacyWhere(viewer) },
  });
  if (visible === 0) throw new TaskNotFoundError("task");
}

// NOTE: The same for a write that names the attachment: a file whose task is hidden by privacy is the
// same 404 as one that does not exist.
export async function authorizeAttachment(
  viewer: ProjectViewer,
  id: bigint,
): Promise<{ id: bigint; taskId: bigint }> {
  attachmentSettings();
  const row = await prisma.attachment.findUnique({
    where: { id },
    select: { id: true, taskId: true },
  });
  if (!row) throw new AttachmentNotFoundError();
  const visible = await prisma.task.count({
    where: { id: row.taskId, project: privacyWhere(viewer) },
  });
  if (visible === 0) throw new AttachmentNotFoundError();
  return row;
}

async function announce(
  tx: TransactionClient,
  changes: TaskChange[] | undefined,
  task: { id: bigint; projectId: bigint },
): Promise<void> {
  if (!changes) return;
  changes.push(
    ...(await withAudiences(tx, [
      { taskId: task.id, projectId: task.projectId, action: "attachments" },
    ])),
  );
}

// NOTE: The rows of a task a reader may list: complete, not removed, oldest first.
const listedWhere = (taskId: bigint) =>
  ({ taskId, status: "READY", deletedAt: null }) as const;

export async function listAttachments(
  viewer: ProjectViewer,
  taskId: bigint,
): Promise<AttachmentView[] | null> {
  attachmentSettings();
  // NOTE: The check and the read in one REPEATABLE READ snapshot, like `listComments`: access revoked
  // between the two cannot leak a file the check would have refused.
  return prisma.$transaction(
    async (tx) => {
      const task = await tx.task.findFirst({
        where: { AND: [{ id: taskId }, taskVisibleWhere(viewer)] },
        select: { id: true },
      });
      if (!task) return null;
      return listOfCheckedTask(tx, taskId);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

// NOTE: Only inside the transaction that checked the task's visibility, in the same REPEATABLE READ
// snapshot (`listAttachments`, `task_get` through `getTaskWith`): read on its own, after a check made
// elsewhere, it would list files of a task the reader may no longer see.
export async function listOfCheckedTask(
  db: TransactionClient,
  taskId: bigint,
): Promise<AttachmentView[]> {
  const rows = await db.attachment.findMany({
    where: listedWhere(taskId),
    orderBy: { id: "asc" },
    select: ATTACHMENT_SELECT,
  });
  return serializeRows(rows, db);
}

// NOTE: Step 1 of an upload: a PENDING row bound to an opaque key. Nothing is recorded yet; the file
// exists for the task only once it completes.
export async function beginUpload(
  taskId: bigint,
  input: AttachmentDeclaration & { commentId?: bigint | null },
  actor: TaskActor,
  tx: TransactionClient,
): Promise<AttachmentView> {
  const file = declared(input);
  await requireVisibleTask(tx, actor.viewer, taskId);
  // NOTE: fazer-ai/projects#694. A file that would pass the organization's storage is refused before
  // any row or URL exists; `complete` checks the real size again.
  await assertStorageRoom(tx, actor.viewer.orgId, file.size);
  const row = await tx.attachment.create({
    data: {
      orgId: actor.viewer.orgId,
      taskId,
      uploadTaskId: taskId,
      commentId: input.commentId ?? null,
      uploadedById: actor.viewer.userId,
      uploadedVia: actor.via,
      storageKey: newStorageKey(),
      uploadKey: newUploadKey(),
      ...file,
    },
    select: ATTACHMENT_SELECT,
  });
  return serializeRow(row, tx);
}

// NOTE: The presigned PUT for a PENDING attachment, made fresh on every call (a replayed begin gets a
// live URL, never the one recorded minutes ago). null once the file is complete or gone. Every PUT URL
// is made here, and only after `writableUntil` has been pushed past its expiry by one conditional
// UPDATE: that statement and the sweep's `FOR UPDATE` serialize on the row, so either the sweep sees
// the new deadline and leaves the row, or it deleted the row first and no URL is signed. A URL can
// therefore never outlive the row that lets the sweep find its object (Codex r1 on #234).
// NOTE: The same statement is the authorization, so nothing can change between the check and the
// signature: the uploader asking, and the task visible to them NOW (not in the trash, its project not
// deleted, its privacy). The ledger's reauthorization before a replay checks privacy only, so without
// this a replayed begin signed a fresh URL for a trashed task and kept pushing `writable_until`, which
// held the sweep off a deleted project's files (Codex r8 on #234). The URL writes `uploadKey`, never
// the served key.
// NOTE: `taskVisibleWhere` for the row aliased `a`, in SQL, so it can sit in the same conditional
// UPDATE that extends `writable_until`.
function taskVisibleNowSql(viewer: ProjectViewer): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.id = a.task_id AND t.deleted_at IS NULL AND p.deleted_at IS NULL
      AND ${privacySql(viewer, Prisma.raw("p"))}
  )`;
}

export async function uploadFor(id: string, viewer: ProjectViewer) {
  const { urlTtlSeconds } = attachmentSettings();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + urlTtlSeconds * 1000);
  const [row] = await prisma.$queryRaw<
    Array<{
      upload_key: string;
      content_type: string;
      size: number;
      sha256: string | null;
    }>
  >`
    UPDATE attachments a
    SET writable_until = GREATEST(COALESCE(a.writable_until, ${expiresAt}), ${expiresAt})
    WHERE a.id = ${BigInt(id)} AND a.status = 'PENDING' AND a.deleted_at IS NULL
      AND a.upload_key IS NOT NULL AND a.uploaded_by_id = ${viewer.userId}
      AND ${taskVisibleNowSql(viewer)}
    RETURNING a.upload_key, a.content_type, a.size, a.sha256
  `;
  if (!row) return null;
  const signed = presignUpload({
    key: row.upload_key,
    contentType: row.content_type,
    size: row.size,
    sha256: row.sha256,
    now,
  });
  return {
    method: "PUT" as const,
    url: signed.url,
    headers: signed.headers,
    expiresAt: signed.expiresAt.toISOString(),
  };
}

// NOTE: Locked, then checked in the order a probe must not tell apart: gone, removed, on a task the
// caller cannot see, and (for `complete`) someone else's pending upload are all the same 404.
async function lockAttachment(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
): Promise<{ row: AttachmentRow; task: { id: bigint; projectId: bigint } }> {
  await tx.$queryRaw`SELECT "id" FROM "attachments" WHERE "id" = ${id} FOR UPDATE`;
  // NOTE: A tombstone (`sweptAt`) is gone for every write, restore included: its object was deleted.
  const row = await tx.attachment.findFirst({
    where: { id, sweptAt: null },
    select: ATTACHMENT_SELECT,
  });
  if (!row) throw new AttachmentNotFoundError();
  try {
    const task = await requireVisibleTask(tx, viewer, row.taskId);
    return { row, task };
  } catch (error) {
    if (error instanceof TaskNotFoundError) throw new AttachmentNotFoundError();
    throw error;
  }
}

// NOTE: Step 3, in two halves. This one runs after the idempotency key is reserved and BEFORE the
// transaction (the ledger's `outside` phase for REST, the tool's `stage` for MCP), since no bucket I/O
// happens inside an interactive transaction (Codex r2 on #234) and a request the ledger refuses must
// do none at all (Codex r9 on #234). It reads what the PUT left under `uploadKey` once, hashing it as
// it arrives and bounded by the declared size, checks size, type and, when one was declared, the
// hash, and writes those exact bytes to a key of this attempt alone, a fresh `attachments/<uuid>`
// (`newStorageKey`), recorded in `attachment_attempts` BEFORE the write so the sweep owns it
// whatever happens next. `completeUpload` then publishes it. No URL writes that key and no other
// attempt shares it, so however late an attempt lands, it can never change a published file (Codex
// r8 and r9 on #234: a lease on a shared key could not promise that). Bun's S3 client has no
// CopyObject (measured on 1.4.2), hence the read and the write. null when there is nothing this
// caller may copy (complete, someone else's, gone, task not visible now); `completeUpload` tells
// those apart under the lock.
export type FrozenUpload = { key: string; sha256: string } | null;

export async function freezeUpload(
  id: bigint,
  viewer: ProjectViewer,
): Promise<FrozenUpload> {
  const writableUntil = new Date(Date.now() + SERVER_WRITE_WINDOW_MS);
  const [row] = await prisma.$queryRaw<
    Array<{
      upload_key: string;
      content_type: string;
      size: number;
      sha256: string | null;
      key: string;
    }>
  >`
    WITH target AS (
      SELECT a.id, a.org_id, a.upload_key, a.storage_key, a.content_type, a.size, a.sha256
      FROM attachments a
      WHERE a.id = ${id} AND a.status = 'PENDING' AND a.deleted_at IS NULL
        AND a.upload_key IS NOT NULL AND a.uploaded_by_id = ${viewer.userId}
        AND ${taskVisibleNowSql(viewer)}
    ), attempt AS (
      -- NOTE: An attempt is its attachment's organization's.
      INSERT INTO attachment_attempts (attachment_id, key, writable_until, org_id)
      SELECT t.id, ${newStorageKey()}, ${writableUntil}, t.org_id
      FROM target t
      RETURNING key
    )
    SELECT t.upload_key, t.content_type, t.size, t.sha256, attempt.key
    FROM target t, attempt
  `;
  if (!row) return null;
  // NOTE: a missing or wrongly sized object is refused on its metadata alone: nothing is read. The
  // attempt's row stays behind with no object, and the sweep drops it. A size the bucket would not
  // state (an edge that compressed the HEAD anyway) is judged on the bytes read below.
  const stat = await statObject(row.upload_key);
  if (!stat) throw new AttachmentRuleError("not_uploaded");
  if (
    (stat.size !== null && stat.size !== row.size) ||
    normalizeContentType(stat.type) !== row.content_type
  ) {
    throw new AttachmentRuleError("mismatch");
  }
  const read = await readHashed(row.upload_key, row.size);
  if (!read) throw new AttachmentRuleError("not_uploaded");
  if (
    read.bytes.byteLength !== row.size ||
    (row.sha256 !== null && row.sha256 !== read.sha256)
  ) {
    throw new AttachmentRuleError("mismatch");
  }
  // NOTE: a write may only START before the attempt's deadline, which the sweep waits out; one that
  // got here too late gives up, and a retry makes a new attempt.
  if (Date.now() >= writableUntil.getTime()) {
    throw new AttachmentRuleError("stale_attempt");
  }
  await writeObject(row.key, read.bytes, row.content_type);
  return { key: row.key, sha256: read.sha256 };
}

export async function completeUpload(
  id: bigint,
  frozen: FrozenUpload,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<AttachmentView> {
  const { row, task } = await lockAttachment(tx, actor.viewer, id);
  if (row.deletedAt !== null) throw new AttachmentNotFoundError();
  if (row.status === "READY") return serializeRow(row, tx);
  if (row.uploadedById !== actor.viewer.userId) {
    throw new AttachmentNotFoundError();
  }
  if (!frozen) throw new AttachmentRuleError("not_uploaded");
  await assertUploadStayed(tx, id);
  // NOTE: fazer-ai/projects#694. The size the bytes were checked against, under the organization's
  // lock: two uploads begun when both fit are refused here if together they do not.
  await holdStorageRoom(tx, actor.viewer.orgId, row.size);
  // NOTE: Publishing is taking the attempt off the sweep's list, under its row lock: either this
  // commits first and the sweep never sees it, or the sweep took it first and this refuses (the
  // caller completes again, with a new attempt). The attachment row is locked, so only one attempt
  // is ever published; the others stay listed and the sweep deletes them.
  const { count } = await tx.attachmentAttempt.deleteMany({
    where: { key: frozen.key, attachmentId: id, sweptAt: null },
  });
  if (count !== 1) throw new AttachmentRuleError("stale_attempt");
  const updated = await tx.attachment.update({
    where: { id },
    data: {
      status: "READY",
      completedAt: new Date(),
      storageKey: frozen.key,
      sha256: frozen.sha256,
    },
    select: ATTACHMENT_SELECT,
  });
  await announce(tx, changes, task);
  await recordActivity(tx, {
    orgId: actor.viewer.orgId,
    entityType: "TASK",
    entityId: task.id,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: "task.attachment_added",
    meta: activityMeta(updated),
  });
  return serializeRow(updated, tx);
}

// NOTE: The one-call path (the MCP base64 tool), in the two halves every write the server makes
// itself goes through (`stageAndWrite`, then `finishStaged`). This half runs BEFORE the caller's
// transaction: the privacy check, the decoding, the staging row and the bucket write.
export async function stageInlineUpload(
  actor: TaskActor,
  taskId: bigint,
  input: { fileName: string; contentType?: string | null; base64: string },
): Promise<StagedWrite> {
  const { inlineMaxBytes } = attachmentSettings();
  const size = base64DecodedSize(input.base64);
  if (size > inlineMaxBytes) {
    throw new AttachmentTooLargeError(inlineMaxBytes, "inline");
  }
  // NOTE: fazer-ai/projects#694. Before the bucket is written; `finishStaged` checks again under the
  // organization's lock.
  await assertStorageRoom(prisma, actor.viewer.orgId, size);
  // NOTE: The full predicate (privacy, the trash, a deleted project), not only the privacy the
  // ledger's authorization checks: no staging row and no bucket write for a task the caller cannot
  // see now (Codex r13 on #234). `finishInlineUpload` checks it again inside the transaction.
  if (!(await isTaskVisible(actor.viewer, taskId))) {
    throw new TaskNotFoundError("task");
  }
  const bytes = decodeBase64(input.base64);
  const file = declared({
    fileName: input.fileName,
    contentType: input.contentType,
    size: bytes.byteLength,
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  });
  return stageAndWrite(prisma, bucketClient(), taskId, file, bytes, {
    uploadedById: actor.viewer.userId,
    via: actor.via,
    orgId: actor.viewer.orgId,
  });
}

// NOTE: The other half, inside the caller's transaction (with its idempotency ledger): the task
// checked again, the staged row turned READY, the activity recorded.
export async function finishInlineUpload(
  staged: StagedWrite,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<AttachmentView> {
  const task = await requireVisibleTask(tx, actor.viewer, staged.taskId);
  return finishStaged(
    tx,
    staged,
    task,
    {
      uploadedById: actor.viewer.userId,
      via: actor.via,
      orgId: actor.viewer.orgId,
      externalSource: null,
      externalId: null,
    },
    {
      record: recordActivity,
      announce: (client) => announce(client, changes, task),
      holdRoom: holdStorageRoom,
    },
  );
}

function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) {
    throw new AttachmentRuleError("invalid_base64");
  }
  return new Uint8Array(Buffer.from(clean, "base64"));
}

// NOTE: Soft: the row keeps everything with `deletedAt`, the file leaves the list and answers 404,
// and the sweep deletes the object once the retention window has passed, so a mistaken removal can
// be undone with `restoreAttachment` until then.
export async function removeAttachment(
  id: bigint,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<AttachmentView> {
  const { row, task } = await lockAttachment(tx, actor.viewer, id);
  if (row.deletedAt !== null || row.status !== "READY") {
    throw new AttachmentNotFoundError();
  }
  const deletedAt = new Date();
  await tx.attachment.update({ where: { id }, data: { deletedAt } });
  await announce(tx, changes, task);
  await recordActivity(tx, {
    orgId: actor.viewer.orgId,
    entityType: "TASK",
    entityId: task.id,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: "task.attachment_removed",
    before: { deletedAt: null },
    after: { deletedAt: deletedAt.toISOString() },
    meta: activityMeta(row),
  });
  return serializeRow(row, tx);
}

export async function restoreAttachment(
  id: bigint,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<AttachmentView> {
  const { row, task } = await lockAttachment(tx, actor.viewer, id);
  if (row.status !== "READY") throw new AttachmentNotFoundError();
  if (row.deletedAt === null) return serializeRow(row, tx);
  const restored = await tx.attachment.update({
    where: { id },
    data: { deletedAt: null },
    select: ATTACHMENT_SELECT,
  });
  await announce(tx, changes, task);
  await recordActivity(tx, {
    orgId: actor.viewer.orgId,
    entityType: "TASK",
    entityId: task.id,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: "task.attachment_restored",
    before: { deletedAt: row.deletedAt.toISOString() },
    after: { deletedAt: null },
    meta: activityMeta(restored),
  });
  return serializeRow(restored, tx);
}

// NOTE: The short-lived link to the bytes, for a reader who sees the task now. A raster image may be
// inline (a preview); everything else, and an image asked for as a download, is an attachment.
export async function contentLink(
  viewer: ProjectViewer,
  id: bigint,
  forceDownload: boolean,
): Promise<{
  url: string;
  expiresAt: string;
  disposition: "inline" | "attachment";
}> {
  attachmentSettings();
  const found = await readVisibleAttachment(viewer, id);
  if (!found) throw new AttachmentNotFoundError();
  const disposition = dispositionFor(found.contentType, forceDownload);
  const link = presignDownload({
    key: found.storageKey,
    contentType: found.contentType,
    fileName: found.fileName,
    disposition,
  });
  return {
    url: link.url,
    expiresAt: link.expiresAt.toISOString(),
    disposition,
  };
}

// NOTE: fazer-ai/projects#268. The link the viewer frames a PDF from, or plays an audio or a video from
// (#294): signed `inline` with the type `application/pdf` or the media type, on the bucket's own
// origin, for a reader who sees the task now, and for nothing else. It is answered as data, never as a redirect, so the app's own URL never leads a browser
// to a document served inline; the content route keeps answering `attachment` for it.
export async function previewLink(
  viewer: ProjectViewer,
  id: bigint,
): Promise<{ url: string; expiresAt: string }> {
  attachmentSettings();
  const found = await readVisibleAttachment(viewer, id);
  if (!found) throw new AttachmentNotFoundError();
  const kind = previewKindOf(found.contentType, found.fileName);
  // NOTE: an audio or a video (#294) is served as the media type the rules pick from a fixed list,
  // never as what the uploader declared otherwise.
  const contentType =
    kind === "pdf"
      ? "application/pdf"
      : kind === "audio" || kind === "video"
        ? mediaTypeOf(found.contentType, found.fileName)
        : null;
  if (!contentType) throw new AttachmentRuleError("no_preview");
  const link = presignDownload({
    key: found.storageKey,
    contentType,
    fileName: found.fileName,
    disposition: "inline",
  });
  return { url: link.url, expiresAt: link.expiresAt.toISOString() };
}

// NOTE: fazer-ai/projects#294. The text of a text, code, markdown, CSV/TSV or JSON file, for the
// viewer: at most `TEXT_PREVIEW_MAX_BYTES` of its stored bytes, cut on a character boundary, for a
// reader who sees the task now. Read by the server and answered as `text/plain` from the app's origin,
// so the bucket needs no CORS for a GET and the browser never meets the file as a document. Bytes that
// are not UTF-8 (a Latin-1 file, a binary under a text name) are refused, never shown as mojibake.
export async function textPreview(
  viewer: ProjectViewer,
  id: bigint,
): Promise<{
  text: string;
  size: number;
  shownBytes: number;
  truncated: boolean;
}> {
  attachmentSettings();
  const found = await readVisibleAttachment(viewer, id);
  if (!found) throw new AttachmentNotFoundError();
  const kind = previewKindOf(found.contentType, found.fileName);
  if (!kind || !TEXT_PREVIEW_KINDS.includes(kind)) {
    throw new AttachmentRuleError("no_preview");
  }
  const bytes = await readPrefix(found.storageKey, TEXT_PREVIEW_MAX_BYTES);
  if (!bytes) throw new AttachmentNotFoundError();
  const decoded = decodeTextPreview(bytes, found.size, TEXT_PREVIEW_MAX_BYTES);
  if (!decoded) throw new AttachmentRuleError("not_text");
  return { ...decoded, size: found.size };
}

// NOTE: One READY attachment by id, for a reader who sees its task (`attachment_delete`'s `before`).
export async function getAttachment(
  viewer: ProjectViewer,
  id: bigint,
): Promise<AttachmentView | null> {
  const row = await readVisibleAttachment(viewer, id);
  return row ? serializeRow(row, prisma) : null;
}

// NOTE: The file and its task's visibility in one REPEATABLE READ snapshot, like `listAttachments`:
// read apart, a file removed before its task was shared could be handed to a reader who only gained
// access after, and its bytes stay stored for the retention window (Codex r20 on #234).
async function readVisibleAttachment(viewer: ProjectViewer, id: bigint) {
  return prisma.$transaction(
    async (tx) => {
      const row = await tx.attachment.findFirst({
        where: { id, status: "READY", deletedAt: null },
        select: ATTACHMENT_SELECT,
      });
      if (!row) return null;
      const visible = await tx.task.count({
        where: { AND: [{ id: row.taskId }, taskVisibleWhere(viewer)] },
      });
      return visible === 0 ? null : row;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
