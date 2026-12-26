// NOTE: fazer-ai/projects#677 (docs/portability.md 3.3 and 3.4). Where an export's files live: the
// attachments bucket when the four `ATTACHMENTS_S3_*` are set, `EXPORTS_DIR` otherwise. Two kinds of
// object per export, both under its own uuid and never a name of the organization or a person:
// - the staged records of phase 1, `exports/<uuid>/staging/<file>`, which phase 2 reads on any
//   replica and which go once the export is READY or FAILED;
// - the zip, `exports/<uuid>.zip`, uploaded as a multipart upload whose parts phase 2 checkpoints, so a
//   run on another replica resumes it.
// Bun's S3 client has no multipart upload a caller can resume (its writer keeps the upload id to
// itself), so the four calls of a resumable one are signed here with the same SigV4 as the upload URL.

import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isMissingObject } from "@/api/features/attachments/attachments.bucket";
import { signQueryUrl } from "@/api/features/attachments/attachments.presign";
import {
  bucketClient,
  deleteObject,
} from "@/api/features/attachments/attachments.storage";
import config from "@/config";

export type ExportBackend = "bucket" | "dir";

export function exportBackend(): ExportBackend {
  return config.attachments ? "bucket" : "dir";
}

// NOTE: Which store a backend means right now, with no secret in it: the bucket's endpoint and name,
// or the local directory. Kept on the export's row, so a cleanup or a download never acts on another
// store than the one that holds the files (an EXPORTS_BUCKET pointed elsewhere mid-life).
export function storageLocation(backend: ExportBackend): string {
  // NOTE: Resolved and normalized, so `./data/exports` and its absolute path name the same store, and
  // the same relative setting from another working directory does not.
  // NOTE: With no bucket, one replica owns EXPORTS_DIR (docs/self-hosting.md): the path is the store.
  if (backend === "dir") return `dir:${resolve(config.exports.dir)}`;
  const bucket = config.attachments;
  if (!bucket) return "bucket:none";
  // NOTE: Only the endpoint's scheme, host and path: a userinfo or a query in the URL could carry a
  // credential, and this goes into every export row.
  let endpoint = bucket.endpoint;
  try {
    const url = new URL(bucket.endpoint);
    endpoint = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    endpoint = new Bun.CryptoHasher("sha256")
      .update(bucket.endpoint)
      .digest("hex")
      .slice(0, 16);
  }
  return `bucket:${endpoint}/${bucket.bucket}`;
}

export class StorageMovedError extends Error {
  constructor() {
    super(
      "exports: the files are in a store this instance no longer points at",
    );
    this.name = "StorageMovedError";
  }
}

// NOTE: True when the row's recorded store is the one the backend points at now. A row from before
// the location was recorded is taken as current.
export function sameLocation(
  staging: { backend?: ExportBackend; location?: string } | null,
): boolean {
  if (!staging?.location) return true;
  const backend = staging.backend ?? exportBackend();
  if (backend === "bucket" && exportBackend() !== "bucket") return false;
  return staging.location === storageLocation(backend);
}

export const zipKey = (uuid: string) => `exports/${uuid}.zip`;
export const stagingPrefix = (uuid: string) => `exports/${uuid}/staging/`;

// NOTE: A local directory of the process: phase 1's spool before it goes to the bucket, or, with no
// bucket, the whole export. Under EXPORTS_DIR so an operator gives it a volume once.
export function localPath(key: string): string {
  return join(config.exports.dir, key);
}

// NOTE: Everything an export keeps on the local disk is a whole organization's or a person's data,
// so it is the service's alone: directories 0700 and files 0600, created that way before a byte is
// written, whatever the process's umask.
export async function privateDir(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

export async function privateFile(path: string) {
  await privateDir(dirname(path));
  await (await open(path, "w", 0o600)).close();
}

export async function writeLocal(key: string, bytes: Uint8Array | string) {
  const path = localPath(key);
  await privateFile(path);
  await Bun.write(path, bytes);
}

export async function removeLocal(key: string) {
  await rm(localPath(key), { recursive: true, force: true });
}

// NOTE: An object's bytes, streamed, from wherever the backend keeps it; null when it is gone.
export async function openStream(
  backend: ExportBackend,
  key: string,
): Promise<AsyncIterable<Uint8Array> | null> {
  if (backend === "dir") {
    const file = Bun.file(localPath(key));
    if (!(await file.exists())) return null;
    return file.stream() as unknown as AsyncIterable<Uint8Array>;
  }
  const s3 = bucketClient();
  const file = s3.file(key);
  try {
    if (!(await file.exists())) return null;
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
  return file.stream() as unknown as AsyncIterable<Uint8Array>;
}

export async function readAllStream(
  stream: AsyncIterable<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    length += chunk.length;
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

export async function putObject(
  backend: ExportBackend,
  key: string,
  bytes: Uint8Array | string,
) {
  if (backend === "dir") return writeLocal(key, bytes);
  await bucketClient().write(key, bytes);
}

// NOTE: A local file copied to the bucket streamed, never read whole into memory: a staged entity file
// of a large organization is as large as its comments.
export async function putLocalFile(key: string, path: string) {
  await bucketClient().write(key, Bun.file(path));
}

// NOTE: The size of an object in the bucket, or null when there is none.
export async function objectSize(key: string): Promise<number | null> {
  try {
    const file = bucketClient().file(key);
    if (!(await file.exists())) return null;
    return (await file.stat()).size;
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
}

export async function removeObject(backend: ExportBackend, key: string) {
  if (backend === "dir") return removeLocal(key);
  await deleteObject(key);
}

// NOTE: Every object under a prefix, for the staging of one export: listed and deleted, page by page. An
// aborted `signal` cancels the delete under way and starts no other; Bun's list takes none, so one
// under way ends by itself and nothing follows it. Under a signal, which bounds it, an object the
// bucket refuses, or leaves with no answer for `objectTimeoutMs`, does not stop the ones after it (fazer-ai/projects#900), and the call still fails at
// the end, naming it. Without one the first refusal ends it.
export async function removePrefix(
  backend: ExportBackend,
  prefix: string,
  signal?: AbortSignal,
  objectTimeoutMs = 10_000,
) {
  if (backend === "dir") return removeLocal(prefix);
  const s3 = bucketClient();
  let startAfter: string | undefined;
  const refused: string[] = [];
  let reason: unknown;
  while (true) {
    const page = await s3.list({ prefix, maxKeys: 1000, startAfter });
    const keys = (page.contents ?? []).map((o) => o.key);
    for (const key of keys)
      try {
        await deleteObject(
          key,
          signal &&
            AbortSignal.any([signal, AbortSignal.timeout(objectTimeoutMs)]),
        );
      } catch (error) {
        if (!signal || signal.aborted) throw error;
        refused.push(key);
        reason ??= error;
      }
    if (!page.isTruncated || keys.length === 0) break;
    startAfter = keys[keys.length - 1];
  }
  if (refused.length > 0)
    throw new Error(
      `the bucket refused ${refused.length} object(s) under ${prefix}, ${refused.slice(0, 3).join(", ")}`,
      { cause: reason },
    );
}

// NOTE: A multipart upload of the zip, its state a plain object the export's checkpoint holds.
export interface MultipartState {
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string; size: number }>;
  // NOTE: The bytes written past the last whole part when the checkpoint was taken, kept as an object
  // of the staging (`key`, `size`) so a resumed run starts with them held (R2 wants every part but the
  // last of one size, so a checkpoint cannot cut a short part).
  carry?: { key: string; size: number } | null;
  // NOTE: The size of every part but the last, fixed when the upload starts (8 MiB, more for a zip
  // that would need more than 9,000 parts).
  partBytes?: number;
}

function signed(
  method: string,
  key: string,
  query: Record<string, string>,
  headers: Record<string, string> = {},
): string {
  const settings = config.attachments;
  if (!settings) throw new Error("exports: no bucket configured");
  const endpoint = new URL(settings.endpoint);
  const base = endpoint.pathname.replace(/\/+$/, "");
  const encode = (value: string) =>
    encodeURIComponent(value).replace(
      /[!'()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  const path = `${base}/${encode(settings.bucket)}/${key.split("/").map(encode).join("/")}`;
  return signQueryUrl({
    method,
    origin: endpoint.origin,
    path,
    region: settings.region,
    accessKeyId: settings.accessKeyId,
    secretAccessKey: settings.secretAccessKey,
    expiresIn: 600,
    headers,
    query,
    now: new Date(),
  });
}

async function expectOk(response: Response, what: string): Promise<string> {
  const body = await response.text();
  if (!response.ok)
    throw new Error(`exports: ${what} answered ${response.status}`);
  return body;
}

export async function startMultipart(key: string): Promise<MultipartState> {
  const response = await Bun.fetch(
    signed("POST", key, { uploads: "" }, { "content-type": "application/zip" }),
    { method: "POST", headers: { "content-type": "application/zip" } },
  );
  const body = await expectOk(response, "CreateMultipartUpload");
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(body)?.[1];
  if (!uploadId) throw new Error("exports: CreateMultipartUpload gave no id");
  return { uploadId, parts: [] };
}

export async function uploadPart(
  key: string,
  state: MultipartState,
  bytes: Uint8Array,
): Promise<void> {
  const partNumber = state.parts.length + 1;
  const response = await Bun.fetch(
    signed(
      "PUT",
      key,
      { partNumber: String(partNumber), uploadId: state.uploadId },
      { "content-length": String(bytes.length) },
    ),
    { method: "PUT", body: bytes as unknown as BodyInit },
  );
  await expectOk(response, "UploadPart");
  const etag = response.headers.get("etag");
  if (!etag) throw new Error("exports: UploadPart gave no ETag");
  state.parts.push({ partNumber, etag, size: bytes.length });
}

export async function completeMultipart(
  key: string,
  state: MultipartState,
): Promise<void> {
  const xml = `<CompleteMultipartUpload>${state.parts
    .map(
      (p) =>
        `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag
          .replaceAll("&", "&amp;")
          .replaceAll('"', "&quot;")}</ETag></Part>`,
    )
    .join("")}</CompleteMultipartUpload>`;
  const response = await Bun.fetch(
    signed("POST", key, { uploadId: state.uploadId }),
    { method: "POST", body: xml },
  );
  const body = await expectOk(response, "CompleteMultipartUpload");
  // NOTE: S3 may answer 200 and an <Error> in the body when the completion fails late.
  if (/<Error>/.test(body))
    throw new Error("exports: CompleteMultipartUpload failed");
}

export async function abortMultipart(
  key: string,
  uploadId: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await Bun.fetch(signed("DELETE", key, { uploadId }), {
    method: "DELETE",
    signal,
  });
  if (!response.ok && response.status !== 404)
    throw new Error(
      `exports: AbortMultipartUpload answered ${response.status}`,
    );
}

// NOTE: The download of a READY export: a GET signed for five minutes, served as an attachment under
// the archive's own name (3.4), as attachments are.
// The link never outlives the export: a READY export seconds from its expiry gets a link of those
// seconds, so the bucket does not serve the file past it while the hourly sweep has yet to delete it.
export function presignZip(
  key: string,
  fileName: string,
  expiresAt: Date,
  now: Date = new Date(),
): string {
  const settings = config.attachments;
  const remaining = Math.floor((expiresAt.getTime() - now.getTime()) / 1000);
  return bucketClient().presign(key, {
    method: "GET",
    expiresIn: Math.max(
      1,
      Math.min(settings?.urlTtlSeconds ?? 300, 300, remaining),
    ),
    type: "application/zip",
    contentDisposition: `attachment; filename="${fileName.replace(/[^\x20-\x7e]|"/g, "_")}"`,
  });
}

export async function objectExists(backend: ExportBackend, key: string) {
  if (backend === "dir") return Bun.file(localPath(key)).exists();
  try {
    return await bucketClient().file(key).exists();
  } catch (error) {
    if (isMissingObject(error)) return false;
    throw error;
  }
}

// NOTE: fazer-ai/projects#677 on #894. What an organization's deletion removes for one export row,
// whatever state the row is in: with a bucket, its zip and everything under `exports/<uuid>/` (every
// attempt's staging and carry, written before the row says so too), the prefix as one key ending in
// `/` that the deletion lists and deletes (`removePrefix`); with EXPORTS_DIR, the same two paths on
// this replica's disk, which the deletion removes at once. An unfinished multipart upload is no
// object, so its id comes back for the deletion to abort.
export const EXPORT_PREFIX_KEY = (uuid: string) => `exports/${uuid}/`;

export function exportObjectsOf(row: {
  uuid: string;
  staging: unknown;
  checkpoint: unknown;
}): {
  bucketKeys: string[];
  localKeys: string[];
  upload: { key: string; uploadId: string } | null;
} {
  const staging = row.staging as { backend?: ExportBackend } | null;
  const backend = staging?.backend ?? exportBackend();
  const keys = [zipKey(row.uuid), EXPORT_PREFIX_KEY(row.uuid)];
  if (backend === "dir")
    return {
      bucketKeys: [],
      localKeys: [zipKey(row.uuid), `exports/${row.uuid}`],
      upload: null,
    };
  const multipart = (
    row.checkpoint as { multipart?: { uploadId?: string } | null } | null
  )?.multipart;
  return {
    bucketKeys: keys,
    localKeys: [`exports/${row.uuid}`],
    upload: multipart?.uploadId
      ? { key: zipKey(row.uuid), uploadId: multipart.uploadId }
      : null,
  };
}
