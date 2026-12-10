import { S3Client } from "bun";
import type { AttachmentsConfig } from "@/api/features/attachments/attachments.settings";

// NOTE: fazer-ai/projects#210. The bucket client for a set of settings, and the shape of its keys,
// with nothing else: no app config, no side effect on import. `attachments.storage.ts` builds the
// app's client from `config.attachments` with it, and a CLI can build its own from the environment
// (Codex r12 on #234).
export function s3For(settings: AttachmentsConfig): S3Client {
  return new S3Client({
    endpoint: settings.endpoint,
    bucket: settings.bucket,
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
    region: settings.region,
  });
}

export function newStorageKey(): string {
  return `attachments/${crypto.randomUUID()}`;
}

// NOTE: Where a presigned PUT writes. Never the served key: complete copies from here (see
// `freezeUpload`).
export function newUploadKey(): string {
  return `uploads/${crypto.randomUUID()}`;
}

// NOTE: What Bun's client and an S3-compatible bucket answer for a key that is not there.
export function isMissingObject(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "NoSuchKey" || code === "ERR_S3_FILE_NOT_FOUND";
}
