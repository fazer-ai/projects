import type { AttachmentStatus, UserKind } from "@/../generated/prisma/client";
import {
  isRasterImage,
  normalizeContentType,
  type PreviewKind,
  previewKindOf,
  SHA256_HEX,
  sanitizeFileName,
} from "@/api/features/attachments/attachments.rules";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: fazer-ai/projects#210. What an attachment is, as rows and as answers, with nothing else: no
// Prisma singleton, no app config, no side effect on import. The service builds on it, and so does
// the import core a CLI runs with its own client (Codex r12 on #234).

export class AttachmentNotFoundError extends Error {
  constructor() {
    super("attachment not found");
    this.name = "AttachmentNotFoundError";
  }
}

export class AttachmentTooLargeError extends Error {
  constructor(
    readonly limitBytes: number,
    readonly path: "upload" | "inline",
  ) {
    super(`attachment over ${limitBytes} bytes`);
    this.name = "AttachmentTooLargeError";
  }
}

// NOTE: fazer-ai/projects#694 (docs/saas.md, section 3.3). The file would take the organization past
// its storage (`entitlementsOf(orgId).storageBytes`): a 413 `storage_quota` with what is used and what
// is allowed. Nothing is ever deleted for being over it.
export class StorageQuotaError extends Error {
  constructor(
    readonly usedBytes: bigint,
    readonly allowedBytes: bigint,
  ) {
    super(`storage quota: ${usedBytes} of ${allowedBytes} bytes in use`);
    this.name = "StorageQuotaError";
  }
}

export type AttachmentRule =
  | "invalid_type"
  | "invalid_sha256"
  | "invalid_base64"
  | "empty"
  | "not_uploaded"
  | "mismatch"
  | "stale_attempt"
  | "stale_write"
  // NOTE: fazer-ai/projects#1317. A pending file a merge or its undo carried to another task.
  | "task_changed"
  | "no_preview"
  | "not_text";

export class AttachmentRuleError extends Error {
  constructor(readonly rule: AttachmentRule) {
    super(rule);
    this.name = "AttachmentRuleError";
  }
}

export const ATTACHMENT_SELECT = {
  id: true,
  taskId: true,
  commentId: true,
  storageKey: true,
  fileName: true,
  contentType: true,
  size: true,
  sha256: true,
  status: true,
  deletedAt: true,
  createdAt: true,
  completedAt: true,
  uploadedById: true,
  uploadedBy: { select: { id: true, handle: true, name: true, kind: true } },
} as const;

export interface AttachmentRow {
  id: bigint;
  taskId: bigint;
  commentId: bigint | null;
  storageKey: string;
  fileName: string;
  contentType: string;
  size: number;
  sha256: string | null;
  status: AttachmentStatus;
  deletedAt: Date | null;
  createdAt: Date;
  completedAt: Date | null;
  uploadedById: bigint | null;
  uploadedBy: {
    id: bigint;
    handle: string;
    name: string | null;
    kind: UserKind;
  } | null;
}

export interface AttachmentView {
  id: string;
  taskId: string;
  commentId: string | null;
  fileName: string;
  contentType: string;
  size: number;
  sha256: string | null;
  status: AttachmentStatus;
  uploadedBy: {
    id: string;
    handle: string;
    name: string | null;
    kind: UserKind;
  } | null;
  // NOTE: The app's URL, which checks visibility on every request and redirects to a short-lived
  // link; the one to put in markdown or a page. Never the bucket's.
  url: string;
  // NOTE: Whether the content route serves it inline (a raster image), i.e. whether it can preview.
  preview: boolean;
  // NOTE: What the in-app viewer shows (fazer-ai/projects#268, #294): an image through `url`; a PDF, an
  // audio or a video through `GET /attachments/:id/preview`; text, code, markdown, CSV/TSV and JSON
  // through `GET /attachments/:id/text`; null for a file that only downloads.
  previewKind: PreviewKind | null;
  createdAt: string;
  completedAt: string | null;
}

export function attachmentAppUrl(id: bigint | string): string {
  return `/api/v1/attachments/${id}/content`;
}

// NOTE: `taskNumber` is the task's number in the organization, its id on the wire (S4b). The
// attachment keeps no foreign key to `tasks` (see the schema), so it is read beside the row:
// `serializeRows` does it for a list in one query.
export function serialize(
  row: AttachmentRow,
  taskNumber: bigint | null,
): AttachmentView {
  return {
    id: row.id.toString(),
    taskId: (taskNumber ?? row.taskId).toString(),
    commentId: row.commentId?.toString() ?? null,
    fileName: row.fileName,
    contentType: row.contentType,
    size: row.size,
    sha256: row.sha256,
    status: row.status,
    uploadedBy: row.uploadedBy
      ? {
          id: row.uploadedBy.id.toString(),
          handle: row.uploadedBy.handle,
          name: row.uploadedBy.name,
          kind: row.uploadedBy.kind,
        }
      : null,
    url: attachmentAppUrl(row.id),
    preview: isRasterImage(row.contentType),
    previewKind: previewKindOf(row.contentType, row.fileName),
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

export interface AttachmentDeclaration {
  fileName: string;
  contentType?: string | null;
  size: number;
  sha256?: string | null;
}

export interface Declared {
  fileName: string;
  contentType: string;
  size: number;
  sha256: string | null;
}

// NOTE: The size is checked first and against the configured limit, before anything else is
// written or signed: a file over it never gets a URL.
export function declared(
  input: AttachmentDeclaration,
  maxBytes: number,
): Declared {
  if (!Number.isInteger(input.size) || input.size < 1) {
    throw new AttachmentRuleError("empty");
  }
  if (input.size > maxBytes) {
    throw new AttachmentTooLargeError(maxBytes, "upload");
  }
  const contentType =
    input.contentType == null || input.contentType.trim() === ""
      ? "application/octet-stream"
      : normalizeContentType(input.contentType);
  if (contentType === null) throw new AttachmentRuleError("invalid_type");
  const sha256 = input.sha256?.trim().toLowerCase() || null;
  if (sha256 !== null && !SHA256_HEX.test(sha256)) {
    throw new AttachmentRuleError("invalid_sha256");
  }
  return {
    fileName: sanitizeFileName(input.fileName),
    contentType,
    size: input.size,
    sha256,
  };
}

export function activityMeta(row: AttachmentRow) {
  return {
    attachmentId: row.id.toString(),
    fileName: row.fileName,
    contentType: row.contentType,
    size: row.size,
  };
}

// NOTE: How long a write the server makes itself may take, from the staging row to the object
// landing; the row's `writableUntil`, which the sweep waits out.
export const SERVER_WRITE_WINDOW_MS = 15 * 60_000;

export interface StagedWrite {
  id: bigint;
  taskId: bigint;
}

// NOTE: `db` is the caller's client, its transaction when there is one (a query on the pool from
// inside one waits on a connection the transaction may be holding). Passed in, never imported:
// this file stays free of the app's singleton and config, like the rest of the model.
export async function serializeRows(
  rows: readonly AttachmentRow[],
  db: TransactionClient,
): Promise<AttachmentView[]> {
  const ids = [...new Set(rows.map((row) => row.taskId))];
  const found =
    ids.length === 0
      ? []
      : await db.$queryRaw<Array<{ id: bigint; number: bigint }>>`
          SELECT id, number FROM tasks WHERE id = ANY(${ids}::bigint[])`;
  const numbers = new Map(found.map((row) => [row.id, row.number]));
  return rows.map((row) => serialize(row, numbers.get(row.taskId) ?? null));
}

export async function serializeRow(
  row: AttachmentRow,
  db: TransactionClient,
): Promise<AttachmentView> {
  const [view] = await serializeRows([row], db);
  return view as AttachmentView;
}
