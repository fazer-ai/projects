import { describe } from "bun:test";
import { S3Client } from "bun";
import { dbUp } from "@/tests/utils/integration-db";
import { api, json } from "./principals";
import { type Headers, okJson } from "./tasks";

// NOTE: fazer-ai/projects#210. The attachment tests that need a real S3-compatible bucket read it
// from `TEST_ATTACHMENTS_S3_*` (a local MinIO, docs/attachments.md), which `tests/setup.ts` hands to
// the app as its `ATTACHMENTS_S3_*`. Without them those tests skip, like the database ones; in CI a
// bucket that is configured and does not answer fails instead of skipping.

export const bucketEnv = {
  endpoint: process.env.TEST_ATTACHMENTS_S3_ENDPOINT?.trim() ?? "",
  bucket: process.env.TEST_ATTACHMENTS_S3_BUCKET?.trim() ?? "",
  accessKeyId: process.env.TEST_ATTACHMENTS_S3_ACCESS_KEY_ID?.trim() ?? "",
  secretAccessKey:
    process.env.TEST_ATTACHMENTS_S3_SECRET_ACCESS_KEY?.trim() ?? "",
  region: process.env.TEST_ATTACHMENTS_S3_REGION?.trim() || "auto",
};

const configured =
  bucketEnv.endpoint !== "" &&
  bucketEnv.bucket !== "" &&
  bucketEnv.accessKeyId !== "" &&
  bucketEnv.secretAccessKey !== "";

// NOTE: The bucket as the tests see it, apart from the app's own client: what is in it is checked
// here without going through the code under test.
export const bucket = new S3Client({
  endpoint: bucketEnv.endpoint || "http://127.0.0.1:1",
  bucket: bucketEnv.bucket || "unset",
  accessKeyId: bucketEnv.accessKeyId || "unset",
  secretAccessKey: bucketEnv.secretAccessKey || "unset",
  region: bucketEnv.region,
});

async function reachable(): Promise<boolean> {
  try {
    await bucket.exists("attachments/probe");
    return true;
  } catch {
    return false;
  }
}

export const bucketUp = configured && dbUp ? await reachable() : false;

if (configured && !bucketUp && dbUp && process.env.CI) {
  throw new Error(
    `TEST_ATTACHMENTS_S3_* names a bucket at ${bucketEnv.endpoint} that does not answer. In CI that is a failure, not a skip.`,
  );
}
if (dbUp && !bucketUp) {
  console.warn(
    "\n[integration] attachment tests that need a bucket SKIPPED: set TEST_ATTACHMENTS_S3_* (docs/attachments.md).\n",
  );
}

export function describeWithBucket(name: string, fn: () => void): void {
  describe.skipIf(!bucketUp)(name, fn);
}

export interface Attachment {
  id: string;
  taskId: string;
  commentId: string | null;
  fileName: string;
  contentType: string;
  size: number;
  sha256: string | null;
  status: "PENDING" | "READY";
  uploadedBy: { id: string; handle: string; name: string | null; kind: string };
  url: string;
  preview: boolean;
  previewKind: string | null;
  createdAt: string;
}

export interface Upload {
  method: "PUT";
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

export const sha256Hex = (bytes: Uint8Array | string) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

export function bytesOf(size: number, seed = 7): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out[i] = x & 0xff;
  }
  return out;
}

export const beginUpload = (
  headers: Headers,
  taskId: string,
  body: Record<string, unknown>,
  extra: Headers = {},
) =>
  json(`/api/v1/tasks/${taskId}/attachments`, "POST", body, {
    ...headers,
    ...extra,
  });

export const completeUpload = (headers: Headers, id: string) =>
  api(`/api/v1/attachments/${id}/complete`, { method: "POST", headers });

export const listAttachments = (headers: Headers, taskId: string) =>
  api(`/api/v1/tasks/${taskId}/attachments`, { headers });

export const attachmentContent = (headers: Headers, id: string, query = "") =>
  api(`/api/v1/attachments/${id}/content${query}`, { headers });

export const attachmentPreview = (headers: Headers, id: string) =>
  api(`/api/v1/attachments/${id}/preview`, { headers });

export const attachmentText = (headers: Headers, id: string) =>
  api(`/api/v1/attachments/${id}/text`, { headers });

export const deleteAttachment = (headers: Headers, id: string) =>
  api(`/api/v1/attachments/${id}`, { method: "DELETE", headers });

export const restoreAttachment = (headers: Headers, id: string) =>
  api(`/api/v1/attachments/${id}/restore`, { method: "POST", headers });

// NOTE: `Bun.fetch`, the native one: the preload replaces the global `fetch` with happy-dom's.
export async function putTo(upload: Upload, body: Uint8Array | string) {
  return Bun.fetch(upload.url, {
    method: upload.method,
    headers: upload.headers,
    body: body as BodyInit,
  });
}

// NOTE: The three steps a browser takes: declare, send the bytes straight to the bucket, complete.
export async function uploadFile(
  headers: Headers,
  taskId: string,
  file: { fileName: string; contentType: string; bytes: Uint8Array | string },
  options: { sha256?: boolean } = {},
): Promise<Attachment> {
  const bytes =
    typeof file.bytes === "string"
      ? new TextEncoder().encode(file.bytes)
      : file.bytes;
  const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
    await beginUpload(headers, taskId, {
      fileName: file.fileName,
      contentType: file.contentType,
      size: bytes.byteLength,
      ...(options.sha256 === false ? {} : { sha256: sha256Hex(bytes) }),
    }),
    201,
  );
  const put = await putTo(begun.upload, bytes);
  if (put.status !== 200) {
    throw new Error(
      `PUT to the bucket failed: ${put.status} ${await put.text()}`,
    );
  }
  const done = await okJson<{ attachment: Attachment }>(
    await completeUpload(headers, begun.attachment.id),
  );
  return done.attachment;
}

export async function storageKeyOf(id: string): Promise<string> {
  const { prisma } = await import("@/tests/utils/integration-db");
  const [row] = await prisma.$queryRaw<Array<{ storage_key: string }>>`
    SELECT "storage_key" FROM "attachments" WHERE "id" = ${BigInt(id)}
  `;
  if (!row) throw new Error(`no attachment ${id}`);
  return row.storage_key;
}

// NOTE: Where the presigned PUT writes (Codex r8 on #234); complete copies it to `storageKeyOf`.
export async function uploadKeyOf(id: string): Promise<string> {
  const { prisma } = await import("@/tests/utils/integration-db");
  const [row] = await prisma.$queryRaw<Array<{ upload_key: string | null }>>`
    SELECT "upload_key" FROM "attachments" WHERE "id" = ${BigInt(id)}
  `;
  if (!row?.upload_key) throw new Error(`no upload key for attachment ${id}`);
  return row.upload_key;
}

export async function objectExists(storageKey: string): Promise<boolean> {
  return bucket.exists(storageKey);
}

// NOTE: A stand-in bucket whose PUTs hang until released (Codex r2 on #234): the app is pointed at it
// through `config.attachments`, so a test can look at the database WHILE a server write is in flight.
// It stores nothing; what it proves is what the app holds open meanwhile.
export async function holdingBucket() {
  const config = (await import("@/config")).default;
  const original = config.attachments;
  if (!original) throw new Error("holdingBucket needs a configured bucket");
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let seen: () => void = () => {};
  const putSeen = new Promise<void>((resolve) => {
    seen = resolve;
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      await request.arrayBuffer();
      if (request.method === "PUT") {
        seen();
        await released;
      }
      return new BunResponse("", { status: 200, headers: { etag: '"held"' } });
    },
  });
  config.attachments = {
    ...original,
    endpoint: `http://127.0.0.1:${server.port}`,
  };
  return {
    putSeen,
    release,
    async stop() {
      release();
      config.attachments = original;
      await server.stop(true);
    },
  };
}

// NOTE: A stand-in bucket that relays every request to the real one through the test's own client,
// except that the first PUT whose key matches `hold` waits until released (Codex r9 on #234): a test
// can then let a write land AFTER something else happened, wherever the app chose to send it.
export async function relayBucket(hold: (key: string) => boolean) {
  const config = (await import("@/config")).default;
  const original = config.attachments;
  if (!original) throw new Error("relayBucket needs a configured bucket");
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let seen: (key: string) => void = () => {};
  const putSeen = new Promise<string>((resolve) => {
    seen = resolve;
  });
  let holding = true;
  const prefix = `/${original.bucket}/`;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      const key = path.startsWith(prefix) ? path.slice(prefix.length) : path;
      const file = bucket.file(key);
      if (request.method === "PUT") {
        const body = new Uint8Array(await request.arrayBuffer());
        if (holding && hold(key)) {
          holding = false;
          seen(key);
          await released;
        }
        await bucket.write(key, body, {
          type: request.headers.get("content-type") ?? undefined,
        });
        return new BunResponse("", {
          status: 200,
          headers: { etag: '"relay"' },
        });
      }
      if (request.method === "DELETE") {
        await bucket.delete(key);
        return new BunResponse(null, { status: 204 });
      }
      if (!(await file.exists())) {
        return new BunResponse("<Error><Code>NoSuchKey</Code></Error>", {
          status: 404,
          headers: { "content-type": "application/xml" },
        });
      }
      const stat = await file.stat();
      const headers = {
        "content-type": stat.type,
        "content-length": String(stat.size),
        etag: stat.etag,
        "last-modified": stat.lastModified.toUTCString(),
      };
      if (request.method === "HEAD") {
        return new BunResponse(null, { status: 200, headers });
      }
      return new BunResponse(await file.arrayBuffer(), {
        status: 200,
        headers,
      });
    },
  });
  config.attachments = {
    ...original,
    endpoint: `http://127.0.0.1:${server.port}`,
  };
  return {
    putSeen,
    release,
    async stop() {
      release();
      config.attachments = original;
      await server.stop(true);
    },
  };
}

// NOTE: Sessions of this database inside an open transaction, other than the one asking.
export async function openTransactions(): Promise<number> {
  const { prisma } = await import("@/tests/utils/integration-db");
  const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database()
      AND pid <> pg_backend_pid()
      AND state IN ('idle in transaction', 'idle in transaction (aborted)')
  `;
  return row?.n ?? 0;
}

// NOTE: A stand-in bucket that is down: every request answers 503, so a delete fails (Codex r3 on #234).
export async function failingBucket() {
  const config = (await import("@/config")).default;
  const original = config.attachments;
  if (!original) throw new Error("failingBucket needs a configured bucket");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      await request.arrayBuffer();
      return new BunResponse("down", { status: 503 });
    },
  });
  config.attachments = {
    ...original,
    endpoint: `http://127.0.0.1:${server.port}`,
  };
  return {
    async stop() {
      config.attachments = original;
      await server.stop(true);
    },
  };
}

// NOTE: fazer-ai/projects#292. The types Cloudflare's edge compresses in front of R2, as far as these
// tests need: text, JSON, XML, SVG.
const COMPRESSIBLE =
  /^(text\/|application\/(json|xml|javascript)|image\/svg\+xml)/;

// NOTE: A stand-in for R2 behind Cloudflare's edge (fazer-ai/projects#292): every request is relayed
// to the real bucket through the test's own client, and a HEAD or GET of a compressible type, from a
// request whose `accept-encoding` allows gzip, answers `content-encoding: gzip`, a weak etag and no
// `content-length` (the GET's body gzipped), as measured against production. `identity` gets the
// plain answer, unless `ignoreIdentity` stands for an edge that compresses anyway. Bun.serve writes
// `content-length: 0` on a HEAD with no body, so the compressed HEAD carries a length of 0 next to its
// encoding: the value Bun's `stat()` read in production, and one no reader may trust. MinIO never
// compresses, which is why no test saw the bug.
export async function gzipBucket(options: { ignoreIdentity?: boolean } = {}) {
  const config = (await import("@/config")).default;
  const original = config.attachments;
  if (!original) throw new Error("gzipBucket needs a configured bucket");
  const prefix = `/${original.bucket}/`;
  let compressed = 0;
  let reads = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      const key = path.startsWith(prefix) ? path.slice(prefix.length) : path;
      const file = bucket.file(key);
      if (request.method === "PUT") {
        const body = new Uint8Array(await request.arrayBuffer());
        await bucket.write(key, body, {
          type: request.headers.get("content-type") ?? undefined,
        });
        return new BunResponse("", {
          status: 200,
          headers: { etag: '"gzip-relay"' },
        });
      }
      if (request.method === "DELETE") {
        await bucket.delete(key);
        return new BunResponse(null, { status: 204 });
      }
      if (!(await file.exists())) {
        return new BunResponse("<Error><Code>NoSuchKey</Code></Error>", {
          status: 404,
          headers: { "content-type": "application/xml" },
        });
      }
      const stat = await file.stat();
      const accepts = (request.headers.get("accept-encoding") ?? "")
        .toLowerCase()
        .split(",")
        .map((part) => part.trim());
      const gzip =
        COMPRESSIBLE.test(stat.type) &&
        (accepts.includes("gzip") || options.ignoreIdentity === true);
      const headers: Record<string, string> = {
        "content-type": stat.type,
        "last-modified": stat.lastModified.toUTCString(),
      };
      if (gzip) {
        compressed += 1;
        headers["content-encoding"] = "gzip";
        headers.etag = `W/${stat.etag}`;
      } else {
        headers["content-length"] = String(stat.size);
        headers.etag = stat.etag;
      }
      if (request.method === "HEAD") {
        return new BunResponse(null, { status: 200, headers });
      }
      reads += 1;
      const body = new Uint8Array(await file.arrayBuffer());
      return new BunResponse(gzip ? Bun.gzipSync(body) : body, {
        status: 200,
        headers,
      });
    },
  });
  config.attachments = {
    ...original,
    endpoint: `http://127.0.0.1:${server.port}`,
  };
  return {
    // NOTE: How many answers went out gzipped, so a test can show the stand-in was in the way.
    compressed: () => compressed,
    // NOTE: How many GETs reached it, so a test can show a refusal came from the HEAD alone.
    reads: () => reads,
    async stop() {
      config.attachments = original;
      await server.stop(true);
    },
  };
}
