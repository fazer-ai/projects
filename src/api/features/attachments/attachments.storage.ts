import type { S3Client } from "bun";
import {
  isMissingObject,
  newStorageKey,
  newUploadKey,
  s3For,
} from "@/api/features/attachments/attachments.bucket";
import { presignPut } from "@/api/features/attachments/attachments.presign";
import {
  contentDispositionHeader,
  type Disposition,
} from "@/api/features/attachments/attachments.rules";
import { ATTACHMENT_DEFAULTS } from "@/api/features/attachments/attachments.settings";
import config, { type AttachmentsConfig } from "@/config";

// NOTE: fazer-ai/projects#210. The one place that talks to the bucket, through Bun's own S3 client (no
// dependency): the object's metadata, a delete, the bytes the server itself sends (the MCP base64
// tool) and the presigned GET. The presigned PUT is signed in
// `attachments.presign.ts`, see why there. The client is rebuilt when `config.attachments` is
// replaced, which the tests do.

export class AttachmentsUnavailableError extends Error {
  constructor() {
    super("attachments are not configured");
    this.name = "AttachmentsUnavailableError";
  }
}

let cached: { settings: AttachmentsConfig; client: S3Client } | null = null;

export function attachmentSettings(): AttachmentsConfig {
  const settings = config.attachments;
  if (!settings) throw new AttachmentsUnavailableError();
  return settings;
}

// NOTE: Whether attachments are on and the limits in force, the one answer of
// GET /api/v1/attachments/limits and the MCP's attachment_limits (fazer-ai/projects#594). Never throws
// for the feature being off: it is how a client learns that it is.
export function attachmentLimits() {
  const settings = config.attachments;
  return {
    configured: settings !== null,
    maxBytes: settings?.maxBytes ?? ATTACHMENT_DEFAULTS.maxBytes,
    inlineMaxBytes:
      settings?.inlineMaxBytes ?? ATTACHMENT_DEFAULTS.inlineMaxBytes,
    urlTtlSeconds: settings?.urlTtlSeconds ?? ATTACHMENT_DEFAULTS.urlTtlSeconds,
  };
}

// NOTE: The app's client, for code that takes one (the import core).
export function bucketClient(): S3Client {
  return client().client;
}

function client(): { settings: AttachmentsConfig; client: S3Client } {
  const settings = attachmentSettings();
  if (cached?.settings !== settings) {
    cached = {
      settings,
      client: s3For(settings),
    };
  }
  return cached;
}

export { newStorageKey, newUploadKey };

export function hexToBase64(hex: string): string {
  return Buffer.from(hex, "hex").toString("base64");
}

export function presignUpload(input: {
  key: string;
  contentType: string;
  size: number;
  sha256: string | null;
  now?: Date;
}) {
  const settings = attachmentSettings();
  return presignPut(settings, {
    key: input.key,
    contentType: input.contentType,
    size: input.size,
    sha256Base64: input.sha256 ? hexToBase64(input.sha256) : null,
    expiresIn: settings.urlTtlSeconds,
    now: input.now ?? new Date(),
  });
}

// NOTE: The download link: a GET valid for `urlTtlSeconds`, whose response type and disposition the
// bucket takes from the signed query (`response-content-type`, `response-content-disposition`), so
// what the browser receives is decided here, never by the object's own metadata.
export function presignDownload(input: {
  key: string;
  contentType: string;
  fileName: string;
  disposition: Disposition;
}): { url: string; expiresAt: Date } {
  const { settings, client: s3 } = client();
  const url = s3.presign(input.key, {
    method: "GET",
    expiresIn: settings.urlTtlSeconds,
    type: input.contentType,
    contentDisposition: contentDispositionHeader(
      input.disposition,
      input.fileName,
    ),
  });
  return {
    url,
    expiresAt: new Date(Date.now() + settings.urlTtlSeconds * 1000),
  };
}

// NOTE: The stored object's size and type, or null when there is no such object. A HEAD of our own,
// presigned, asking for `identity`: R2 sits behind Cloudflare's edge, which gzips compressible types
// for a request that accepts it and then answers with no `content-length`, and Bun's `stat()` sends
// `accept-encoding: gzip, ...` and reads that as a size of 0 (fazer-ai/projects#292). A size is taken
// only from an answer with no `content-encoding`; an edge that compresses anyway gives `size: null`,
// and the caller judges the length on the bytes it reads.
export async function statObject(
  key: string,
): Promise<{ size: number | null; type: string } | null> {
  const { client: s3 } = client();
  // NOTE: `Bun.fetch`, the native one, which the test preload's happy-dom `fetch` does not replace.
  const response = await Bun.fetch(
    s3.presign(key, { method: "HEAD", expiresIn: 60 }),
    { method: "HEAD", headers: { "accept-encoding": "identity" } },
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`HEAD of an attachment object answered ${response.status}`);
  }
  const encoding = response.headers.get("content-encoding")?.trim() ?? "";
  const length = response.headers.get("content-length");
  const size =
    (encoding === "" || encoding.toLowerCase() === "identity") &&
    length !== null &&
    /^\d+$/.test(length)
      ? Number(length)
      : null;
  return { size, type: response.headers.get("content-type") ?? "" };
}

// NOTE: The bytes under `key` and their SHA-256, hashed as they arrive in one read, so what is
// hashed is exactly what is returned. It stops reading past `maxBytes`, so an object bigger than the
// caller expects costs at most that much memory (the returned `bytes` is then longer than asked for,
// and the caller refuses it). null when there is no such object. Bun's client decodes a gzipped answer
// from an edge that compresses (measured on 1.4.2 against a stand-in that gzips like Cloudflare), so
// what is hashed is the stored bytes, not the encoding (fazer-ai/projects#292).
export async function readHashed(
  key: string,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; sha256: string } | null> {
  const { client: s3 } = client();
  const hasher = new Bun.CryptoHasher("sha256");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    const reader = s3.file(key).stream().getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        chunks.push(value);
        if (length > maxBytes) break;
        hasher.update(value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { bytes, sha256: hasher.digest("hex") };
}

// NOTE: At most the first `maxBytes` of the object under `key`, for the viewer's text preview
// (fazer-ai/projects#294); null when there is no such object. It stops reading once it has them, so a
// big file costs the cap. Decoded like `readHashed`: behind an edge that gzips, these are the stored
// bytes.
export async function readPrefix(
  key: string,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const { client: s3 } = client();
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  try {
    const reader = s3.file(key).stream().getReader();
    try {
      while (length < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        const take = Math.min(value.byteLength, maxBytes - length);
        bytes.set(value.subarray(0, take), length);
        length += take;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
  return bytes.subarray(0, length);
}

// NOTE: fazer-ai/projects#900. With a `signal` the delete is a request of our own, presigned like the
// HEAD above, since Bun's client takes none: aborting it closes the request instead of leaving it to
// run. It answers what that client does (200 and 204 are gone, and so is a key that was not there, the
// S3 error `NoSuchKey` or a bare 404), but never follows a redirect, whose answer says nothing about
// this object. The signature outlives a clock 15 minutes off, which a signed header is allowed too.
async function deleteAbortable(
  s3: S3Client,
  key: string,
  signal: AbortSignal,
): Promise<void> {
  const response = await Bun.fetch(
    s3.presign(key, { method: "DELETE", expiresIn: 15 * 60 }),
    { method: "DELETE", redirect: "manual", signal },
  );
  const body = await response.text();
  if (response.status === 200 || response.status === 204) return;
  const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1];
  if (response.status === 404 && (code === "NoSuchKey" || body.trim() === ""))
    return;
  throw new Error(
    `DELETE of an object answered ${response.status}${code ? ` ${code}` : ""}`,
  );
}

export async function deleteObject(
  key: string,
  signal?: AbortSignal,
): Promise<void> {
  const { client: s3 } = client();
  if (signal) return deleteAbortable(s3, key, signal);
  try {
    await s3.delete(key);
  } catch (error) {
    if (!isMissingObject(error)) throw error;
  }
}

export async function writeObject(
  key: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<void> {
  const { client: s3 } = client();
  await s3.write(key, bytes, { type: contentType });
}

export async function readObject(key: string): Promise<Uint8Array> {
  const { client: s3 } = client();
  return new Uint8Array(await s3.file(key).arrayBuffer());
}

export function storageOrigin(
  settings: AttachmentsConfig | null,
): string | null {
  return settings ? new URL(settings.endpoint).origin : null;
}
