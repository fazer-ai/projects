#!/usr/bin/env bun
// NOTE: fazer-ai/projects#1163. `bun cdn:upload [dist]` copies the build's hashed files
// (dist/assets/build/, src/shared/build-assets.ts) to the bucket a CDN worker in front of the app
// serves them from (workers/cdn, docs/cdn-r2-setup.md). Any S3 compatible bucket, through Bun's
// S3 client: Cloudflare R2, AWS S3, MinIO.
//
// Additive and idempotent: it never deletes, because a pod of the previous release still serves the
// previous hashes while a rollout runs and an open tab keeps asking for them, and a key already in the
// bucket is left alone, since under assets/build/ a name is its content. Nothing else of dist/ goes
// up: the document, the service worker, the manifest and public/assets/ can change under the same
// name, and the worker passes a path it does not find in the bucket to the app.
//
// With none of the five CDN_S3_* variables it says the upload is off and exits 0. With any of them,
// CDN_S3_REGION alone included, the four required ones must all be there, or it fails naming the
// missing ones before any S3 call: a half-configured upload is a mistake, and a green run that copied
// nothing would pass for one that ran.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { S3Client } from "bun";
import { BUILD_ASSETS_DIR } from "../src/shared/build-assets";

export const UPLOAD_ENV = [
  "CDN_S3_ENDPOINT",
  "CDN_S3_BUCKET",
  "CDN_S3_ACCESS_KEY_ID",
  "CDN_S3_SECRET_ACCESS_KEY",
] as const;

export interface UploadTarget {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface PlannedObject {
  key: string;
  file: string;
  contentType: string;
}

// NOTE: what the upload needs from a bucket, so the tests can hand it one in memory.
export interface Bucket {
  exists(key: string): Promise<boolean>;
  write(key: string, file: string, contentType: string): Promise<void>;
}

export function uploadTargetFromEnv(
  env: Record<string, string | undefined>,
): { target: UploadTarget } | { off: true } | { missing: string[] } {
  const missing = UPLOAD_ENV.filter((name) => !env[name]?.trim());
  if (missing.length === UPLOAD_ENV.length && !env.CDN_S3_REGION?.trim()) {
    return { off: true };
  }
  if (missing.length > 0) return { missing };
  return {
    target: {
      endpoint: (env.CDN_S3_ENDPOINT ?? "").trim(),
      bucket: (env.CDN_S3_BUCKET ?? "").trim(),
      region: env.CDN_S3_REGION?.trim() || "auto",
      accessKeyId: (env.CDN_S3_ACCESS_KEY_ID ?? "").trim(),
      secretAccessKey: (env.CDN_S3_SECRET_ACCESS_KEY ?? "").trim(),
    },
  };
}

export async function planUpload(dist: string): Promise<PlannedObject[]> {
  const root = path.join(dist, BUILD_ASSETS_DIR);
  const planned: PlannedObject[] = [];
  for (const entry of await readdir(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    planned.push({
      key: path.relative(dist, file).split(path.sep).join("/"),
      file,
      contentType: Bun.file(file).type || "application/octet-stream",
    });
  }
  return planned.sort((a, b) => a.key.localeCompare(b.key));
}

export function s3Bucket(target: UploadTarget): Bucket {
  const client = new S3Client({
    endpoint: target.endpoint,
    bucket: target.bucket,
    region: target.region,
    accessKeyId: target.accessKeyId,
    secretAccessKey: target.secretAccessKey,
  });
  return {
    exists: (key) => client.file(key).exists(),
    write: async (key, file, contentType) => {
      await client.write(key, Bun.file(file), { type: contentType });
    },
  };
}

export async function uploadAssets({
  dist,
  bucket,
  log = console.log,
}: {
  dist: string;
  bucket: Bucket;
  log?: (line: string) => void;
}): Promise<{ uploaded: string[]; kept: string[] }> {
  const uploaded: string[] = [];
  const kept: string[] = [];
  for (const object of await planUpload(dist)) {
    if (await bucket.exists(object.key)) {
      kept.push(object.key);
      continue;
    }
    await bucket.write(object.key, object.file, object.contentType);
    uploaded.push(object.key);
    log(`  ↑ ${object.key}`);
  }
  return { uploaded, kept };
}

if (import.meta.main) {
  const dist = path.resolve(process.argv[2] ?? "dist");
  const resolved = uploadTargetFromEnv(process.env);
  if ("off" in resolved) {
    console.log(
      `CDN upload off: none of ${[...UPLOAD_ENV, "CDN_S3_REGION"].join(", ")} is set. Nothing was uploaded.`,
    );
    process.exit(0);
  }
  if ("missing" in resolved) {
    console.error(
      `CDN upload misconfigured: ${resolved.missing.join(", ")} not set while other CDN_S3_* variables are. Nothing was uploaded.`,
    );
    process.exit(1);
  }
  console.log(
    `📦 Uploading ${path.join(dist, BUILD_ASSETS_DIR)} to ${resolved.target.bucket} at ${new URL(resolved.target.endpoint).host}`,
  );
  const { uploaded, kept } = await uploadAssets({
    dist,
    bucket: s3Bucket(resolved.target),
  });
  console.log(
    `✅ ${uploaded.length} uploaded, ${kept.length} already there and left alone`,
  );
}
