// NOTE: fazer-ai/projects#949 (docs/portability.md 4.1 and 10.2). The archive's upload: a run is created
// UPLOADING with the key of its object (`imports/<uuid>/archive.zip`) on its row before any address to
// write it is handed out, so no object exists without a row the sweep acts on. With a bucket the
// archive goes up by a presigned PUT straight to it; with EXPORTS_DIR (no bucket), by a PUT to the app's
// own route, which writes it under the same key on the server's disk. `complete` copies the object to
// the run's own file (what the parse and the apply read) and parses it in the same call, so the answer
// is the run in REVIEW with its plan, or FAILED with its refusal, as a run started from an export.

import { randomUUID } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { presignUpload } from "@/api/features/attachments/attachments.storage";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import type { Principal } from "@/api/lib/auth";
import prisma from "@/api/lib/prisma";
import config from "@/config";
import {
  type ExportBackend,
  exportBackend,
  localPath,
  objectSize,
  openStream,
  privateFile,
  putLocalFile,
  removeObject,
} from "./exports.storage";
import {
  ImportForbiddenError,
  type ImportView,
  importView,
  mayStartScope,
  openRun,
  refuseIfWaiting,
} from "./imports.api";
import {
  assertMayImportNow,
  brokeRun,
  dropOwnedArchive,
  IMPORT_PARSE_KIND,
  ImportRefusedError,
  parseImport,
} from "./imports.service";

// NOTE: A presigned PUT is one request, which S3 caps at 5 GB, and the archive bound may be lower.
export const UPLOAD_MAX_BYTES = 5 * 1024 ** 3;

// NOTE: With no bucket the archive comes through this server, whose body limit is Bun's default 128 MiB
// (Codex r1 on #977): a larger archive goes through the bucket, or the CLI (`bun import-archive`).
export const LOCAL_UPLOAD_MAX_BYTES = 128 * 1024 ** 2;

export function uploadLimit(backend: ExportBackend = exportBackend()): number {
  return Math.min(
    config.imports.maxArchiveBytes,
    backend === "dir" ? LOCAL_UPLOAD_MAX_BYTES : UPLOAD_MAX_BYTES,
  );
}

// NOTE: What a run that takes an upload records about it, in `options.upload`: where its objects are
// (the backend at its creation, so a sweep after a change of storage still finds them), the archive's
// key, and the prefix of everything under the run.
export interface RunUpload {
  backend: ExportBackend;
  key: string;
  prefix: string;
  size?: number;
  sha256?: string | null;
  // NOTE: until when the last address handed out can still write the object, which the sweep waits out
  // before it calls the run clean (Codex r1 on #977).
  writableUntil?: string;
  // NOTE: what the completion copied, which a reader on another replica checks its own copy against.
  copied?: { size: number; sha256: string; key?: string };
}

export const uploadOf = (options: unknown): RunUpload | null => {
  const upload = (options as { upload?: RunUpload } | null)?.upload;
  return upload && typeof upload.key === "string" ? upload : null;
};

// NOTE: Where the server keeps the run's own copy, as for a run started from an export.
function archivePathFor(name: string) {
  return resolve(config.exports.dir, "imports", `${name}.zip`);
}

// NOTE: The run, UPLOADING, its objects named on its row. Its scope is known only once the archive is
// read, so until then it is its requester's alone (`mayOpen`).
export async function startUploadImport(
  principal: Principal,
  input: { withoutFiles?: boolean },
): Promise<ImportView> {
  const person = visibilityUserIdOf(principal);
  if (!principal.scopes.includes("write"))
    throw new ImportForbiddenError("personal");
  await assertMayImportNow(principal.orgId, person);
  await refuseIfWaiting(principal, person);
  const uuid = randomUUID();
  const prefix = `imports/${uuid}/`;
  const upload: RunUpload = {
    backend: exportBackend(),
    key: `${prefix}archive.zip`,
    prefix,
  };
  const run = await prisma.import.create({
    data: {
      orgId: principal.orgId,
      uuid,
      source: "projects",
      input: "file",
      requestedById: person,
      status: "UPLOADING",
      uploadKey: upload.key,
      options: {
        withoutFiles: input.withoutFiles === true,
        ownedArchive: true,
        upload: upload as never,
      },
    },
  });
  return importView(run);
}

export interface UploadTarget {
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresAt: string;
}

// NOTE: An address to write the archive to, for a run still UPLOADING: asked again, a new one, for the
// same key. `size` is signed into the PUT, so the bucket refuses any other length.
export async function beginUpload(
  principal: Principal,
  rawId: string,
  input: { size: number; sha256?: string | null },
): Promise<{ run: ImportView; upload: UploadTarget }> {
  const run = await openRun(principal, rawId, { change: true });
  const upload = uploadOf(run.options);
  if (run.status !== "UPLOADING" || !upload)
    throw new ImportRefusedError("not_uploading");
  const limit = uploadLimit(upload.backend);
  if (input.size > limit)
    throw new ImportRefusedError("archive_too_large", {
      size: String(input.size),
      limit: String(limit),
    });
  const sha256 = input.sha256 ?? null;
  let target: UploadTarget;
  if (upload.backend === "dir") {
    // NOTE: the organization in the address, as for what a browser sends by itself, so a session in
    // any organization reaches its own run (Codex r1 on #977).
    const org = await prisma.organization.findUniqueOrThrow({
      where: { id: principal.orgId },
      select: { slug: true },
    });
    target = {
      url: `${new URL(config.publicUrl).origin}/api/v1/imports/${run.id}/upload?org=${encodeURIComponent(org.slug)}`,
      method: "PUT",
      headers: { "content-type": "application/zip" },
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    };
  } else {
    const signed = presignUpload({
      key: upload.key,
      contentType: "application/zip",
      size: input.size,
      sha256,
    });
    target = {
      url: signed.url,
      method: "PUT",
      headers: signed.headers,
      expiresAt: signed.expiresAt.toISOString(),
    };
  }
  const writableUntil =
    upload.writableUntil && upload.writableUntil > target.expiresAt
      ? upload.writableUntil
      : target.expiresAt;
  // NOTE: only a run still UPLOADING as it was read takes the declaration, so an address is never
  // handed out for a run cancelled or completed meanwhile (Codex r1 on #977).
  const changed = await prisma.import.updateMany({
    where: { id: run.id, status: "UPLOADING", updatedAt: run.updatedAt },
    data: {
      options: {
        ...(run.options as object),
        upload: { ...upload, size: input.size, sha256, writableUntil } as never,
      },
    },
  });
  if (changed.count === 0) throw new ImportRefusedError("not_uploading");
  const updated = await prisma.import.findUniqueOrThrow({
    where: { id: run.id },
  });
  // NOTE: a complete by another credential in between moved the run on: its plan is never answered to
  // this one, which may not read it (Codex r8 on #977).
  if (updated.status !== "UPLOADING")
    throw new ImportRefusedError("not_uploading");
  return { run: importView(updated), upload: target };
}

// NOTE: The PUT of a run whose objects are on the server's disk (no bucket): the body is written under
// the run's key, bounded by the size `begin` recorded.
export async function receiveUpload(
  principal: Principal,
  rawId: string,
  body: ReadableStream<Uint8Array> | null,
): Promise<void> {
  const run = await openRun(principal, rawId, { change: true });
  const upload = uploadOf(run.options);
  if (run.status !== "UPLOADING" || !upload || upload.size === undefined)
    throw new ImportRefusedError("not_uploading");
  if (upload.backend !== "dir") throw new ImportRefusedError("not_uploading");
  if (!body) throw new ImportRefusedError("upload_incomplete");
  const path = localPath(upload.key);
  await privateFile(path);
  const writer = Bun.file(path).writer();
  let written = 0;
  try {
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      written += chunk.length;
      if (written > upload.size)
        throw new ImportRefusedError("upload_incomplete");
      await writer.write(chunk);
    }
  } catch (error) {
    await writer.end();
    await rm(path, { force: true });
    throw error;
  }
  await writer.end();
  if (written !== upload.size) {
    await rm(path, { force: true });
    throw new ImportRefusedError("upload_incomplete");
  }
}

// NOTE: The archive is up: it is copied to the run's own file, checked against what `begin` recorded
// (its length, and its sha256 when one was given), and parsed. A run whose scope turns out to be one
// this credential may not start is cancelled with its objects, a 403 as for an export.
export async function completeUpload(
  principal: Principal,
  rawId: string,
): Promise<ImportView> {
  const run = await openRun(principal, rawId, { change: true });
  const upload = uploadOf(run.options);
  if (run.status !== "UPLOADING" || !upload || upload.size === undefined)
    throw new ImportRefusedError("not_uploading");
  const size =
    upload.backend === "dir"
      ? (await Bun.file(localPath(upload.key)).exists())
        ? Bun.file(localPath(upload.key)).size
        : null
      : await objectSize(upload.key);
  if (size === null || size !== upload.size)
    throw new ImportRefusedError("upload_incomplete");
  const stream = await openStream(upload.backend, upload.key);
  if (!stream) throw new ImportRefusedError("upload_incomplete");
  // NOTE: each completion copies to a file of its own, and only the one that claims the run publishes
  // it, so two completes never write or delete each other's copy (Codex r1 on #977).
  const path = archivePathFor(run.uuid);
  const part = `${path}.${randomUUID()}.part`;
  await privateFile(part);
  const writer = Bun.file(part).writer();
  const hash = new Bun.CryptoHasher("sha256");
  let copied = 0;
  try {
    for await (const chunk of stream) {
      copied += chunk.length;
      if (copied > upload.size)
        throw new ImportRefusedError("upload_incomplete");
      hash.update(chunk);
      await writer.write(chunk);
    }
  } catch (error) {
    await writer.end();
    await rm(part, { force: true });
    throw error;
  }
  await writer.end();
  const digest = hash.digest("hex");
  if (copied !== upload.size || (upload.sha256 && digest !== upload.sha256)) {
    await rm(part, { force: true });
    throw new ImportRefusedError("upload_incomplete");
  }
  // NOTE: with a bucket, the checked bytes are published under a key of their own, which no address
  // handed out can write, and that is what another replica reads (Codex r2 on #977).
  const published =
    upload.backend === "bucket"
      ? `${upload.prefix}published-${randomUUID()}.zip`
      : null;
  // NOTE: the copy goes whichever way its publication ends, a bucket or a database that fails included
  // (Codex r3 on #977).
  try {
    if (published) await putLocalFile(published, part);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
  // NOTE: only a run still UPLOADING with the declaration this copy was checked against takes the file,
  // so two completes never parse twice and a newer begin is never answered with older bytes.
  const claimed = await prisma.import
    .updateMany({
      where: { id: run.id, status: "UPLOADING", updatedAt: run.updatedAt },
      data: {
        status: "PARSING",
        // NOTE: the row names one archive, its own file from here on; the object's key stays in
        // `options.upload`, for whoever deletes the run's objects.
        uploadKey: null,
        archivePath: path,
        archiveSize: BigInt(copied),
        options: {
          ...(run.options as object),
          upload: {
            ...upload,
            copied: {
              size: copied,
              sha256: digest,
              ...(published && { key: published }),
            },
          } as never,
        },
      },
    })
    .catch(async (error: unknown) => {
      // NOTE: an outcome not known (a lost connection, a pool timeout) keeps the published copy, which
      // the row may name if the commit went through, and the run's prefix holds for its cleanup; the
      // error goes on as it came (Codex r4 on #977).
      await rm(part, { force: true });
      throw error;
    });
  if (claimed.count === 0) {
    await rm(part, { force: true });
    if (published) await removeObject("bucket", published);
    throw new ImportRefusedError("not_uploading");
  }
  await rename(part, path);
  try {
    await parseImport(principal.orgId, run.id);
  } catch (error) {
    // NOTE: the run is FAILED with the reason, which the answer carries.
    brokeRun(error, run.id, IMPORT_PARSE_KIND);
  }
  let parsed = await prisma.import.findUniqueOrThrow({ where: { id: run.id } });
  // NOTE: whatever the parse answered, a scope this credential may not start is refused here, and the
  // run goes with its objects (Codex r1 on #977).
  if (parsed.scope !== null && !mayStartScope(principal, parsed.scope)) {
    const canceled = await prisma.import.updateMany({
      where: {
        id: run.id,
        OR: [{ status: "REVIEW" }, { status: "FAILED", appliedAt: null }],
      },
      data: { status: "CANCELED", finishedAt: new Date() },
    });
    // NOTE: only a cancellation that won takes the staging (Codex r2 on #977).
    if (canceled.count > 0) await dropOwnedArchive(parsed);
    throw new ImportForbiddenError(parsed.scope);
  }
  if (parsed.status === "FAILED" && parsed.appliedAt === null) {
    await dropOwnedArchive(parsed);
    parsed = await prisma.import.findUniqueOrThrow({ where: { id: run.id } });
  }
  return importView(parsed);
}
