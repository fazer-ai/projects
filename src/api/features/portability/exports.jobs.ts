// NOTE: fazer-ai/projects#677 (docs/portability.md 3.3 to 3.5). The two jobs of an export:
// - `export_build` (`export:<id>`), scheduled with the row: checks the requester again, takes the
//   snapshot in one run (phase 1, its claim renewed every minute so the reaper never hands it to
//   another replica), makes its staging durable, then assembles the zip (phase 2), which checkpoints
//   and reschedules between parts and resumes on any replica; when it is uploaded the row goes READY
//   for seven days and the person who asked gets one e-mail;
// - `exports_sweep`, once an hour by its planner: deletes the file of an expired export (the row stays
//   as the record of who exported what and when), the staging and the unfinished upload of a failed or
//   cancelled one, and fails an export whose job is gone.

import { join } from "node:path";
import { type Export, Prisma } from "@/../generated/prisma/client";
import {
  type ClaimedJob,
  createJobIfAbsent,
  type JobContext,
  type JobResult,
  type PlannerContext,
  registerJobHandler,
  registerPlanner,
  saveClaimedPayload,
  upsertJob,
} from "@/api/features/core/jobs/jobs.service";
import { runningVersion } from "@/api/features/updates/updates.service";
import { inOrganizationOf, scanClient } from "@/api/lib/cross-org";
import { reportError, reportJobError } from "@/api/lib/error-reporting";
import { inLocale } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { isMailEnabled, MailDeliveryError, sendMail } from "@/api/lib/mail";
import { isOrganizationSuspended } from "@/api/lib/organization-suspension";
import { splitPoolBudget } from "@/api/lib/pool-budget";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { EDITION } from "@/shared/edition";
import {
  isOrganizationAdmin,
  organizationRoleOf,
} from "@/shared/organizations";
import { assertRecord } from "@/shared/portability/archive";
import { ENTITY_NAMES, type EntityName } from "@/shared/portability/format";
import { DEFAULT_MAX_LINE_BYTES } from "@/shared/portability/zip";
import {
  type AssembleCheckpoint,
  AssemblyStoppedError,
  assembleExport,
} from "./exports.assemble";
import { exportReadyEmail } from "./exports.emails";
import {
  announce,
  EXPORT_BUILD_KIND,
  EXPORT_TTL_MS,
  exportBuildKey,
} from "./exports.service";
import { readSnapshot } from "./exports.snapshot";
import {
  abortMultipart,
  type ExportBackend,
  exportBackend,
  localPath,
  objectExists,
  openStream,
  privateDir,
  privateFile,
  putLocalFile,
  removeLocal,
  removeObject,
  removePrefix,
  StorageMovedError,
  sameLocation,
  stagingPrefix,
  storageLocation,
  zipKey,
} from "./exports.storage";
import {
  PERSONAL_EXPORT_REQUEST_KIND,
  PERSONAL_EXPORT_REQUEST_MAIL_KIND,
  sendPersonalExportRequest,
  sendPersonalExportRequestMail,
} from "./personal-export-requests";

export const EXPORTS_SWEEP_KIND = "exports_sweep";
// NOTE: The pace of the job, mutable for the integration suite like `config.jobs`:
// - a claim renewal a minute (3.3), or a third of the claim TTL when an instance runs a shorter one;
// - how long one run of the zip phase goes before it stops at its next checkpoint and reschedules,
//   under the claim TTL, so a long zip spreads over runs that any replica may take;
// - the least time between two checkpoints of the zip phase (each one copies the bytes past the last
//   whole part to the staging).
export const exportPace = {
  keepAliveMs: () => Math.min(60_000, Math.floor(config.jobs.claimTtlMs / 3)),
  zipRunBudgetMs: 2 * 60_000,
  checkpointEveryMs: 15_000,
};
// NOTE: The snapshot's transaction lives as long as the organization takes to read; its own limit is
// a backstop, not a budget (3.3).
const SNAPSHOT_TIMEOUT_MS = 6 * 60 * 60_000;

interface Staging {
  backend: ExportBackend;
  // NOTE: `storageLocation(backend)` when the attempt started: which bucket or directory holds it.
  location?: string;
  // NOTE: This snapshot's own prefix, `exports/<uuid>/staging/<attempt>/`: an attempt never writes where
  // another one staged, and the fenced write that marks the row staged names the prefix it publishes.
  prefix: string;
  exportedAt: string;
  source: {
    instanceUrl: string;
    appVersion: string;
    edition: string;
    organization: {
      uuid: string;
      slug: string;
      oldSlugs: string[];
      ownsLegacyUrls: boolean;
      name: string;
    };
  };
  requestedBy: string;
  counts: Record<EntityName, number>;
}

// NOTE: A run that lost its job (reaped, cancelled, claimed again by another replica) stops at the next
// moment it looks: a record of the snapshot, a checkpoint.
// NOTE: The requester check made inside the snapshot's own transaction refused: permission and data
// describe the same instant, and the build fails with that reason.
class SnapshotRefusedError extends Error {
  constructor(readonly code: keyof typeof EXPORT_ERRORS) {
    super(`exports: refused (${code})`);
    this.name = "SnapshotRefusedError";
  }
}

class ExportSupersededError extends Error {
  constructor() {
    super("exports: this run no longer holds its job");
    this.name = "ExportSupersededError";
  }
}

interface Lease {
  lost: boolean;
}

export class ExportRefusedError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ExportRefusedError";
  }
}

// NOTE: The reasons an export fails with, as `error` on its row: a code, a colon and the sentence a
// person reads when the page has no translation for the code.
export const EXPORT_ERRORS = {
  requester_not_admin:
    "the person who asked is no longer an owner or admin of this organization",
  requester_not_member:
    "the person who asked is no longer in this organization",
  credential_revoked:
    "the key or app the export was asked with was revoked, expired or lost the scope the export needs",
  build_failed: "the export could not be built; ask again",
} as const;

const errorText = (code: keyof typeof EXPORT_ERRORS) =>
  `${code}: ${EXPORT_ERRORS[code]}`;

// NOTE: The requester checked again before anything is read (3.2): the person behind the credential
// is still a member, and an owner or admin for an organization's export; an agent's key still live
// and, for an organization's export, still holding `admin`.
// NOTE: The person behind the export: active, still a member, and an owner or admin for the
// organization's. What the ready e-mail checks, since the person downloads with their own session.
async function personRefusal(
  row: Export,
  db: TransactionClient | typeof prisma = prisma,
): Promise<keyof typeof EXPORT_ERRORS | null> {
  if (row.personId === null) return "requester_not_member";
  const person = await db.user.findUnique({
    where: { id: row.personId },
    select: { deactivatedAt: true },
  });
  if (!person || person.deactivatedAt) return "requester_not_member";
  const role = await organizationRoleOf(db, row.orgId, row.personId);
  if (role === null) return "requester_not_member";
  if (row.scope === "organization" && !isOrganizationAdmin(role))
    return "requester_not_admin";
  return null;
}

async function refusal(
  row: Export,
  db: TransactionClient | typeof prisma = prisma,
): Promise<keyof typeof EXPORT_ERRORS | null> {
  if (row.personId === null || row.requestedById === null)
    return "requester_not_member";
  const [person, requester] = await Promise.all([
    db.user.findUnique({
      where: { id: row.personId },
      select: { deactivatedAt: true },
    }),
    db.user.findUnique({
      where: { id: row.requestedById },
      select: { deactivatedAt: true },
    }),
  ]);
  if (!person || person.deactivatedAt || !requester || requester.deactivatedAt)
    return "requester_not_member";
  const role = await organizationRoleOf(db, row.orgId, row.personId);
  if (role === null) return "requester_not_member";
  if (row.scope === "organization" && !isOrganizationAdmin(role))
    return "requester_not_admin";
  if (row.requestedKeyId !== null) {
    const key = await db.apiKey.findFirst({
      where: { id: row.requestedKeyId, orgId: row.orgId },
      select: { revokedAt: true, expiresAt: true, scopes: true },
    });
    const now = new Date();
    if (
      !key ||
      key.revokedAt ||
      (key.expiresAt && key.expiresAt <= now) ||
      !key.scopes.includes(row.scope === "organization" ? "admin" : "write")
    )
      return "credential_revoked";
  }
  // NOTE: Asked through an OAuth grant: the grant still live for this client and agent (a token not
  // revoked and not expired, access or refresh), with the scope the export needs, so disconnecting the
  // client while the export waits stops it before anything is read.
  if (row.requestedOauthClientId !== null) {
    const now = new Date();
    const needed = row.scope === "organization" ? "admin" : "write";
    const client = await db.mcpOAuthClient.findUnique({
      where: { id: row.requestedOauthClientId },
      select: { clientId: true },
    });
    if (!client) return "credential_revoked";
    const grant = {
      orgId: row.orgId,
      clientId: client.clientId,
      agentId: row.requestedById,
      resource: row.requestedOauthResource ?? "MCP",
      revokedAt: null,
      expiresAt: { gt: now },
      scopes: { has: needed },
    } as const;
    const [access, refresh] = await Promise.all([
      db.mcpOAuthAccessToken.findFirst({
        where: grant,
        select: { id: true },
      }),
      db.mcpOAuthRefreshToken.findFirst({
        where: { ...grant, rotatedAt: null },
        select: { id: true },
      }),
    ]);
    if (!access && !refresh) return "credential_revoked";
  }
  return null;
}

// NOTE: The export failed. From a build run (`job` given) the write is fenced like every other write of
// the run, so a run that lost its job cannot fail an export another run is building; the sweep's
// decision about an export whose job is gone passes no job. Whether the export is failed by this call.
async function fail(
  row: Export,
  code: keyof typeof EXPORT_ERRORS,
  job?: ClaimedJob,
): Promise<boolean> {
  const write = (db: TransactionClient | typeof prisma) =>
    db.export.updateMany({
      where: { id: row.id, status: { in: ["PENDING", "RUNNING"] } },
      data: {
        status: "FAILED",
        error: errorText(code),
        finishedAt: new Date(),
      },
    });
  const changed = job
    ? await fenced(job, write)
    : (await write(prisma)).count > 0;
  if (changed) announce(row);
  return changed;
}

// NOTE: Keeps the claim alive while `work` runs, and stops renewing once it settles. A renewal that
// finds the job gone marks the lease lost, and the work stops at its next look.
async function withKeepAlive<T>(
  context: JobContext,
  work: (lease: Lease) => Promise<T>,
): Promise<T> {
  const lease: Lease = { lost: false };
  const timer = setInterval(() => {
    context
      .keepAlive?.()
      .then((held) => {
        if (held === false) lease.lost = true;
      })
      .catch((error) => {
        logger.warn({ err: error }, "exports: could not renew the claim");
      });
  }, exportPace.keepAliveMs());
  try {
    return await work(lease);
  } finally {
    clearInterval(timer);
  }
}

// NOTE: A write to the export's row that only lands while this run still holds its job: the job's row
// is read under FOR SHARE in the same transaction, so a claim by another replica waits for it, and a
// run reaped or cancelled in between writes nothing (the job ownership rule of docs/jobs.md).
async function fenced(
  job: ClaimedJob,
  write: (tx: TransactionClient) => Promise<{ count: number }>,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const held = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT id FROM jobs
      WHERE id = ${job.id} AND status = 'CLAIMED' AND claim_seq = ${job.claimSeq}
      FOR SHARE
    `;
    if (held.length === 0) return false;
    return (await write(tx)).count > 0;
  });
}

// NOTE: Phase 1: the snapshot, in one REPEATABLE READ transaction set READ ONLY, in the organization's
// row-level security context, spooled to a local directory and then made durable where phase 2 reads
// it (the bucket, or EXPORTS_DIR itself). A run that died here left a spool with no `staged_at`; this
// one discards it and takes a new snapshot.
async function stage(
  row: Export,
  backend: ExportBackend,
  lease: Lease,
  prefix: string,
): Promise<Staging> {
  // NOTE: An attempt that fails leaves no local copy behind: the next one stages under another prefix,
  // and a sweep on another replica cannot reach this disk. What it uploaded goes with the export's
  // prefix when the row ends.
  try {
    return await stageAt(row, backend, lease, prefix);
  } catch (error) {
    await removeLocal(prefix).catch((cleanup) => {
      logger.warn(
        { err: cleanup },
        "exports: could not remove a failed staging",
      );
    });
    throw error;
  }
}

async function stageAt(
  row: Export,
  backend: ExportBackend,
  lease: Lease,
  prefix: string,
): Promise<Staging> {
  const dir = localPath(prefix);
  await privateDir(dir);
  const writers = new Map<
    EntityName,
    ReturnType<ReturnType<typeof Bun.file>["writer"]>
  >();
  const stagedFiles: string[] = [];
  const counted = new Map<EntityName, number>();
  let organization!: { uuid: string; slug: string; name: string };
  let result: Awaited<ReturnType<typeof readSnapshot>>;
  let exportedAt: Date;
  let snapshotRead = false;
  let closeFailure: PromiseRejectedResult | undefined;
  try {
    // NOTE: Opened inside the try, so a failure creating a later file still closes the earlier ones.
    for (const entity of ENTITY_NAMES) {
      const path = join(dir, `${entity}.jsonl`);
      await privateFile(path);
      writers.set(entity, Bun.file(path).writer());
    }
    ({ result, exportedAt } = await prisma.$transaction(
      async (tx) => {
        // NOTE: Allowed after the transaction's first statement (going read-only always is); the
        // isolation level is set by the BEGIN itself.
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        const [stamp] = await tx.$queryRaw<Array<{ now: Date }>>`
          SELECT transaction_timestamp() AS now
        `;
        const now = stamp?.now ?? new Date();
        const refused = await refusal(row, tx);
        if (refused) throw new SnapshotRefusedError(refused);
        // NOTE: The manifest's organization at the snapshot's instant, like every record.
        organization = await tx.organization.findUniqueOrThrow({
          where: { id: row.orgId },
          select: { uuid: true, slug: true, name: true },
        });
        const snapshot = await readSnapshot(
          tx,
          {
            orgId: row.orgId,
            scope: row.scope,
            personId: row.personId as bigint,
            requesterId: row.requestedById,
          },
          {
            write: async (entity, record) => {
              if (lease.lost) throw new ExportSupersededError();
              // NOTE: The reader's own check, here where the entity and the record are both known: a
              // value outside the format fails the build instead of making a READY zip that the
              // import refuses.
              const index = counted.get(entity) ?? 0;
              assertRecord(entity, record, index);
              counted.set(entity, index + 1);
              const line = JSON.stringify(record);
              // NOTE: The reader's line limit too: a record it would refuse as too long fails the
              // build instead of a READY archive the import cannot read.
              if (Buffer.byteLength(line) > DEFAULT_MAX_LINE_BYTES)
                throw new Error(
                  `exports: a ${entity} record is longer than the reader takes`,
                );
              await writers.get(entity)?.write(`${line}\n`);
            },
            check: () => {
              if (lease.lost) throw new ExportSupersededError();
            },
            file: async (name, bytes) => {
              if (lease.lost) throw new ExportSupersededError();
              const path = join(dir, name);
              await privateFile(path);
              await Bun.write(path, bytes);
              stagedFiles.push(name);
            },
          },
        );
        return { result: snapshot, exportedAt: now };
      },
      {
        isolationLevel: "RepeatableRead",
        timeout: SNAPSHOT_TIMEOUT_MS,
        maxWait: 60_000,
      },
    ));
    snapshotRead = true;
  } finally {
    // NOTE: Every writer is closed even when one close fails (a full volume): an open descriptor keeps
    // the disk space of a removed file.
    const closed = await Promise.allSettled(
      [...writers.values()].map(async (writer) => writer.end()),
    );
    closeFailure = closed.find(
      (c): c is PromiseRejectedResult => c.status === "rejected",
    );
  }
  // NOTE: A failed last flush fails a snapshot that read fine; an earlier error stays the one thrown.
  if (closeFailure && snapshotRead) throw closeFailure.reason;
  await privateFile(join(dir, "files.json"));
  await Bun.write(join(dir, "files.json"), JSON.stringify(result.files));
  if (backend === "bucket") {
    for (const name of [
      ...ENTITY_NAMES.map((e) => `${e}.jsonl`),
      ...stagedFiles,
      "files.json",
    ]) {
      if (lease.lost) throw new ExportSupersededError();
      await putLocalFile(`${prefix}${name}`, join(dir, name));
    }
    await removeLocal(prefix);
  }
  return {
    backend,
    prefix,
    exportedAt: exportedAt.toISOString(),
    source: {
      instanceUrl: config.publicUrl,
      // NOTE: The release that wrote it, as the update checker reads it (a stamped build of a
      // package.json still at 0.0.0 names its stamp).
      appVersion: runningVersion(
        config.updateCheck.stampedVersion,
        config.packageInfo.version,
      ),
      edition: EDITION,
      organization: {
        uuid: organization.uuid,
        slug: organization.slug,
        // NOTE: Since fazer-ai/projects#872 a slug the organization left names nothing (2.1).
        oldSlugs: [],
        ownsLegacyUrls: row.orgId === 1n,
        name: organization.name,
      },
    },
    requestedBy: (row.requestedById as bigint).toString(),
    counts: result.counts,
  };
}

function archiveName(slug: string, scope: string, exportedAt: string) {
  const stamp = exportedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `projects-${slug}-${scope}-${stamp}.zip`;
}

async function sha256Of(
  backend: ExportBackend,
  key: string,
  lease: Lease,
): Promise<string> {
  const stream = await openStream(backend, key);
  if (!stream) throw new Error("exports: the zip is not where it was written");
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of stream) {
    // NOTE: A run cancelled or reaped while it reads a large zip back stops at once.
    if (lease.lost) throw new AssemblyStoppedError();
    hash.update(chunk);
  }
  return hash.digest("hex");
}

// NOTE: What an export kept on the side, deleted, and then `cleaned_at` written: the staging (with its
// carry objects), the local spool and staging of this replica, and, for an export that did not end
// READY, its unfinished upload and any zip it wrote. Only a successful deletion marks the row; the
// sweep comes back for one whose mark is missing.
async function cleanAside(
  row: Pick<Export, "id" | "uuid" | "checkpoint" | "staging">,
  options: { zip: boolean },
) {
  const staging = row.staging as {
    backend?: ExportBackend;
    location?: string;
  } | null;
  const backend = staging?.backend ?? exportBackend();
  // NOTE: Files in a store the instance no longer points at stay pending (logged by the sweep) until
  // it points there again, instead of a cleanup of the wrong store marking them gone.
  if (!sameLocation(staging)) throw new StorageMovedError();
  // NOTE: Every attempt's staging and its carries live under `exports/<uuid>/`, which never holds the
  // zip (`exports/<uuid>.zip`).
  await removePrefix(backend, `exports/${row.uuid}/`);
  await removeLocal(`exports/${row.uuid}`);
  if (options.zip) {
    const multipart = (row.checkpoint as AssembleCheckpoint | null)?.multipart;
    if (multipart && backend === "bucket")
      await abortMultipart(zipKey(row.uuid), multipart.uploadId);
    await removeObject(backend, zipKey(row.uuid));
  }
  await prisma.export.updateMany({
    where: { id: row.id },
    data: { cleanedAt: new Date(), checkpoint: Prisma.DbNull },
  });
}

// NOTE: The ready e-mail, its own job (`export_ready_mail`, `export-mail:<id>`) enqueued in the
// transaction that makes the export READY: a run that stops after that commit, or a mail provider
// that fails, leaves the job to retry without rebuilding the archive, and the provider's idempotency
// key `export:<uuid>` keeps it to one message.
export const EXPORT_MAIL_KIND = "export_ready_mail";

async function sendReadyMail(job: ClaimedJob): Promise<JobResult> {
  const exportId = BigInt(
    (job.payload as { exportId?: string } | null)?.exportId ?? "0",
  );
  const row = await prisma.export.findUnique({ where: { id: exportId } });
  // NOTE: Not for an export already past its seven days (a worker back after a long stop), which
  // the download would refuse anyway, nor to a person who may no longer open it (left, deactivated,
  // no longer an admin). The key or grant that asked need not still be live: the person downloads
  // with their own session.
  if (
    row?.status !== "READY" ||
    row.size === null ||
    !row.expiresAt ||
    row.expiresAt <= new Date() ||
    (await personRefusal(row)) ||
    // NOTE: fazer-ai/projects#887. Nothing goes out of an organization the instance operator
    // suspended, as with its pushes: the export page shows the file once it is reactivated.
    (await isOrganizationSuspended(row.orgId))
  )
    return { result: "done" };
  try {
    await notifyReady(row, Number(row.size));
  } catch (error) {
    // NOTE: Only what the transport says may be tried again goes back to the queue: an SMTP relay that
    // dropped the connection after DATA may have delivered, and SMTP knows no idempotency key.
    if (error instanceof MailDeliveryError && !error.retryable) {
      logger.warn(
        { err: error, exportId: row.id.toString() },
        "exports: the ready e-mail failed and is not tried again",
      );
      reportError(error, { route: EXPORT_MAIL_KIND, lost: true });
      return { result: "done" };
    }
    throw error;
  }
  return { result: "done" };
}

async function notifyReady(row: Export, size: number) {
  if (!isMailEnabled() || row.personId === null) return;
  // NOTE: The organization's name and slug now, not the snapshot's: a slug left during a long export
  // names nothing, or another organization (fazer-ai/projects#872).
  const organization = await prisma.organization.findUnique({
    where: { id: row.orgId },
    select: { slug: true, name: true },
  });
  if (!organization) return;
  const { slug, name } = organization;
  const person = await prisma.user.findUnique({
    where: { id: row.personId },
    select: { email: true, kind: true },
  });
  if (!person?.email || person.kind !== "HUMAN") return;
  const rendered = inLocale(row.locale === "en" ? "en" : "pt-BR", () =>
    exportReadyEmail({
      organizationName: name,
      scope: row.scope,
      size,
      url: `${config.publicUrl.replace(/\/+$/, "")}/${slug}/settings/export-import`,
      days: Math.round(EXPORT_TTL_MS / (24 * 60 * 60_000)),
    }),
  );
  await sendMail({
    to: person.email,
    ...rendered,
    // NOTE: The uuid, unique across installations that share one provider account.
    idempotencyKey: `export:${row.uuid}`,
  });
}

// NOTE: How many builds this process runs at once. A build that renews its claim outlives the round
// that started it (docs/jobs.md), so the queue's concurrency does not bound it; past this count a
// build waits for the next round instead of taking another pool connection for hours.
export const exportBuilds = { max: 1, running: 0 };

export async function buildExport(
  job: ClaimedJob,
  context: JobContext,
): Promise<JobResult> {
  const exportId = BigInt(
    (job.payload as { exportId?: string } | null)?.exportId ?? "0",
  );
  let row = await prisma.export.findUnique({ where: { id: exportId } });
  if (!row || (row.status !== "PENDING" && row.status !== "RUNNING"))
    return { result: "done" };
  if (exportBuilds.running >= exportBuilds.max)
    return { result: "reschedule", runAt: new Date(Date.now() + 30_000) };
  // NOTE: The snapshot holds one app connection for its whole read: with a pool that leaves the
  // requests no other one (DATABASE_POOL_MAX of 2), the build fails at once instead of making every
  // request, cancel included, wait for it (docs/self-hosting.md).
  if (splitPoolBudget(config.databasePoolMax).app < 2) {
    logger.error(
      { exportId: row.id.toString(), poolMax: config.databasePoolMax },
      "exports: DATABASE_POOL_MAX leaves requests no connection during a snapshot; set it to 3 or more",
    );
    await fail(row, "build_failed", job);
    return { result: "done" };
  }
  exportBuilds.running += 1;
  // NOTE: The snapshot attempt this run writes and has not published yet.
  let attemptPrefix:
    | { backend: ExportBackend; prefix: string; location: string }
    | undefined;
  try {
    let staging = row.staging as Staging | null;
    // NOTE: A snapshot is taken when there is none, or when the local staging of an instance with no
    // bucket did not survive a container replacement. Every fresh snapshot checks the requester first.
    const snapshotNeeded =
      !row.stagedAt ||
      !staging ||
      (staging.backend === "dir" &&
        !(await objectExists("dir", `${staging.prefix}files.json`)));
    if (snapshotNeeded) {
      const refused = await refusal(row);
      if (refused) {
        await fail(row, refused, job);
        return { result: "done" };
      }
    }
    if (row.status === "PENDING") {
      const pendingId = row.id;
      const started = await fenced(job, (tx) =>
        tx.export.updateMany({
          where: { id: pendingId, status: "PENDING" },
          data: { status: "RUNNING", startedAt: new Date() },
        }),
      );
      if (!started) return { result: "done" };
      row = await prisma.export.findUniqueOrThrow({ where: { id: row.id } });
      announce(row);
    }
    const current = row;
    const key = zipKey(current.uuid);
    if (snapshotNeeded) {
      const backend = exportBackend();
      const prefix = `${stagingPrefix(current.uuid)}${crypto.randomUUID()}/`;
      // NOTE: Where this attempt writes is on the row before anything is written: an instance whose
      // EXPORTS_BUCKET changes before the row ends still cleans the backend that holds the private
      // records. `stagedAt` stays empty, so a retry takes a new snapshot.
      // NOTE: A replacement snapshot (the local staging was lost) also clears the old completion
      // marker and the zip's checkpoint in the same write: only the fenced publication below marks
      // the new attempt staged. An upload the old checkpoint held is aborted first.
      // NOTE: Cleaning what earlier attempts left runs under the claim's heartbeat: many staged icons
      // on a slow bucket must not outlast the claim before the snapshot even starts.
      const location = storageLocation(backend);
      const previous = staging;
      await withKeepAlive(context, async (lease) => {
        const staging = previous;
        const stale = (current.checkpoint as AssembleCheckpoint | null)
          ?.multipart;
        if (stale && staging?.backend === "bucket")
          await abortMultipart(key, stale.uploadId).catch(() => {});
        // NOTE: An earlier attempt that wrote to another backend (the bucket, before EXPORTS_BUCKET went
        // away) is deleted there before the row forgets it. When that backend cannot be reached the
        // attempt throws and retries later, so the row keeps naming where the private records are.
        if (
          staging &&
          (staging.backend !== backend || !sameLocation(staging))
        ) {
          if (!sameLocation(staging)) throw new StorageMovedError();
          await removePrefix(staging.backend, `exports/${current.uuid}/`);
        } else if (staging?.prefix) {
          // NOTE: The attempt this one replaces (interrupted, or whose local files were lost) goes before
          // staging again, so a volume sized for one export is not filled by a partial snapshot.
          await removePrefix(staging.backend, staging.prefix);
          // NOTE: And its local spool, which a bucket attempt that died mid-upload leaves too.
          await removeLocal(staging.prefix);
        }
        if (lease.lost) throw new ExportSupersededError();
      });
      const recorded = await fenced(job, (tx) =>
        tx.export.updateMany({
          where: { id: current.id, status: "RUNNING" },
          data: {
            staging: {
              backend,
              prefix,
              location,
            } as unknown as Prisma.InputJsonValue,
            stagedAt: null,
            checkpoint: Prisma.DbNull,
          },
        }),
      );
      if (!recorded) return { result: "done" };
      attemptPrefix = { backend, prefix, location };
      const fresh = await withKeepAlive(context, (lease) =>
        stage(current, backend, lease, prefix),
      );
      const marked = await fenced(job, (tx) =>
        tx.export.updateMany({
          where: { id: current.id, status: "RUNNING" },
          data: {
            stagedAt: new Date(),
            staging: { ...fresh, location } as unknown as Prisma.InputJsonValue,
            counts: fresh.counts as unknown as Prisma.InputJsonValue,
            checkpoint: Prisma.DbNull,
          },
        }),
      );
      // NOTE: Cancelled, or taken over, while the snapshot ran: its prefix was published nowhere.
      if (!marked) {
        await afterStop(current.id, attemptPrefix);
        return { result: "done" };
      }
      attemptPrefix = undefined;
      staging = fresh;
    }
    const staged = staging as Staging;
    // NOTE: A resumed build reads and writes only the store the row names (3.6): pointed elsewhere, it
    // throws and retries, and the row keeps naming where its files are.
    if (!sameLocation(staged)) throw new StorageMovedError();
    const runStarted = Date.now();
    // NOTE: The lease covers the whole zip phase, the hash read back and the READY write: a claim that
    // lapsed while a large file was hashed would hand a finished build to another run.
    return await withKeepAlive(context, async (lease) => {
      const assembled = await assembleExport({
        backend: staged.backend,
        stagingPrefix: staged.prefix,
        zipKey: key,
        manifest: {
          exportedAt: staged.exportedAt,
          scope: current.scope,
          source: staged.source,
          requestedBy: staged.requestedBy,
        },
        counts: staged.counts,
        includeAttachments: current.includeAttachments,
        checkpoint: (current.checkpoint as AssembleCheckpoint | null) ?? null,
        spoolDir: localPath(`exports/${current.uuid}/spool`),
        checkpointEveryMs: exportPace.checkpointEveryMs,
        shouldStop: () => lease.lost,
        onCheckpoint: async (checkpoint) => {
          if (lease.lost) return false;
          if ((await context.keepAlive?.()) === false) return false;
          const saved = await fenced(job, (tx) =>
            tx.export.updateMany({
              where: { id: current.id, status: "RUNNING" },
              data: {
                checkpoint: checkpoint as unknown as Prisma.InputJsonValue,
              },
            }),
          );
          if (!saved) return false;
          return Date.now() - runStarted < exportPace.zipRunBudgetMs
            ? true
            : "yield";
        },
      });
      if (!assembled.done) {
        const latest = await prisma.export.findUnique({
          where: { id: current.id },
          select: { status: true },
        });
        if (latest?.status !== "RUNNING") return { result: "done" };
        return { result: "reschedule", runAt: new Date(Date.now() + 1000) };
      }
      const sha256 = await sha256Of(staged.backend, key, lease);
      if (lease.lost) return { result: "done" };
      const finishedAt = new Date();
      const ready = await fenced(job, async (tx) => {
        const changed = await tx.export.updateMany({
          where: { id: current.id, status: "RUNNING" },
          data: {
            status: "READY",
            storageKey: key,
            fileName: archiveName(
              staged.source.organization.slug,
              current.scope,
              staged.exportedAt,
            ),
            size: BigInt(assembled.size),
            sha256,
            finishedAt,
            expiresAt: new Date(finishedAt.getTime() + EXPORT_TTL_MS),
            checkpoint: Prisma.DbNull,
          },
        });
        if (changed.count > 0)
          await upsertJob(tx, {
            kind: EXPORT_MAIL_KIND,
            dedupeKey: `export-mail:${current.id}`,
            payload: { exportId: current.id.toString() },
            runAt: new Date(),
            orgId: current.orgId,
          });
        return changed;
      });
      const after = await prisma.export.findUniqueOrThrow({
        where: { id: current.id },
      });
      if (!ready) {
        // NOTE: Cancelled while the last part went up, the file has no READY row to answer for it and
        // goes with the rest; taken over by another run, the row and the file are that run's.
        if (after.status !== "RUNNING" && after.status !== "READY")
          await cleanAside(after, { zip: true });
        return { result: "done" };
      }
      announce(after);
      await cleanAside(after, { zip: false });
      return { result: "done" };
    });
  } catch (error) {
    if (error instanceof SnapshotRefusedError) {
      await fail(row, error.code, job);
      await afterStop(exportId, attemptPrefix);
      return { result: "done" };
    }
    if (
      error instanceof ExportSupersededError ||
      error instanceof AssemblyStoppedError
    ) {
      await afterStop(exportId, attemptPrefix);
      return { result: "done" };
    }
    // NOTE: The last attempt fails the export with a reason the page shows and a retry offered; the
    // earlier ones retry from the checkpoint through the queue's backoff.
    if (job.attempts >= job.maxAttempts) {
      // NOTE: reported once it is written: a cancelled export did not fail, and a write that breaks leaves
      // the job DEAD, which the queue reports.
      if (await fail(row, "build_failed", job)) {
        logger.error(
          { err: error, exportId: exportId.toString() },
          "exports: the export failed for good",
        );
        reportJobError(error, job);
      }
      return { result: "done" };
    }
    throw error;
  } finally {
    exportBuilds.running -= 1;
  }
}

// NOTE: A run that stopped (cancelled, reaped, taken over) cleans up after its own writes once they
// have ended, since an upload in flight when the sweep cleaned the row could land after it: an export
// that ended is cleaned again whole; one another run now holds loses only this run's unpublished
// snapshot prefix. A failure here is logged; the sweep is the net for what is left.
async function afterStop(
  id: bigint,
  attempt:
    | { backend: ExportBackend; prefix: string; location: string }
    | undefined,
): Promise<void> {
  try {
    const row = await prisma.export.findUnique({ where: { id } });
    if (!row) return;
    if (
      row.status === "FAILED" ||
      row.status === "CANCELED" ||
      row.status === "EXPIRED"
    ) {
      // NOTE: Pending again before the second cleanup, so a failure here leaves the row for the sweep
      // (which picks `cleaned_at` null) instead of marked clean over a late object.
      await prisma.export.updateMany({
        where: { id: row.id },
        data: { cleanedAt: null },
      });
      await cleanAside(row, { zip: true });
      return;
    }
    if (!attempt) return;
    const published =
      row.stagedAt !== null &&
      (row.staging as { prefix?: string } | null)?.prefix === attempt.prefix;
    if (!published && attempt.location === storageLocation(attempt.backend))
      await removePrefix(attempt.backend, attempt.prefix);
  } catch (error) {
    logger.warn(
      { err: error, exportId: id.toString() },
      "exports: a stopped run could not clean up after itself",
    );
  }
}

const SWEEP_PAGE = 200;

// NOTE: The sweep drains page after page within a run budget, so a backlog (many exports expiring in
// one hour across organizations) is not left another hour per page; what is left past the budget is
// picked by the reschedule a minute later.
const SWEEP_BUDGET_MS = 2 * 60_000;

// NOTE: Where each pass of the sweep goes on from: the pages move by id, so a row whose cleanup
// failed (logged, left for the next hourly sweep) is not picked again and does not hold back the rows
// after it. A run that stops on its budget saves the cursor in its own job's payload, and the
// reschedule goes on from there instead of from the first page of slow failures.
export interface SweepCursor {
  expired: bigint;
  leftovers: bigint;
  stuck: bigint;
}

function cursorFrom(payload: unknown): SweepCursor {
  const saved = (payload as { cursor?: Record<string, string> } | null)?.cursor;
  const read = (value: string | undefined) => {
    try {
      return value ? BigInt(value) : 0n;
    } catch {
      return 0n;
    }
  };
  return {
    expired: read(saved?.expired),
    leftovers: read(saved?.leftovers),
    stuck: read(saved?.stuck),
  };
}

export async function sweepExports(
  now: Date = new Date(),
  from?: SweepCursor,
): Promise<{ touched: number; more: boolean; cursor: SweepCursor }> {
  const started = Date.now();
  const cursor: SweepCursor = from
    ? { ...from }
    : { expired: 0n, leftovers: 0n, stuck: 0n };
  let touched = 0;
  let more = true;
  while (more && Date.now() - started < SWEEP_BUDGET_MS) {
    const page = await sweepPage(now, cursor);
    touched += page.touched;
    more = page.full;
  }
  return { touched, more, cursor };
}

async function sweepRow(
  orgId: bigint,
  id: bigint,
  what: string,
  work: () => Promise<void>,
): Promise<boolean> {
  try {
    await inOrganizationOf(orgId, work);
    return true;
  } catch (error) {
    logger.warn(
      { err: error, exportId: id.toString() },
      `exports: the sweep could not ${what}; the next run tries again`,
    );
    return false;
  }
}

async function sweepPage(
  now: Date,
  cursor: SweepCursor,
): Promise<{ touched: number; full: boolean }> {
  const db = scanClient();
  let touched = 0;
  const expired = await db.export.findMany({
    where: {
      status: "READY",
      expiresAt: { lte: now },
      id: { gt: cursor.expired },
    },
    select: { id: true, orgId: true, storageKey: true, staging: true },
    orderBy: { id: "asc" },
    take: SWEEP_PAGE,
  });
  for (const row of expired) {
    cursor.expired = row.id;
    const done = await sweepRow(
      row.orgId,
      row.id,
      "expire an export",
      async () => {
        const staging = row.staging as Staging | null;
        if (!sameLocation(staging)) throw new StorageMovedError();
        const backend = staging?.backend ?? exportBackend();
        if (row.storageKey) await removeObject(backend, row.storageKey);
        await prisma.export.updateMany({
          where: { id: row.id, status: "READY" },
          data: { status: "EXPIRED" },
        });
      },
    );
    if (done) touched += 1;
  }

  // NOTE: What a finished export kept on the side and that no run deleted yet (cleaned_at null): a
  // failed or cancelled one, past the time a run still going could write one more object; a ready one
  // whose own cleanup did not finish; an expired one. Filtered in the database, so a page is never
  // spent on rows already done.
  const settled = new Date(now.getTime() - 15 * 60_000);
  const leftovers = await db.export.findMany({
    where: {
      cleanedAt: null,
      id: { gt: cursor.leftovers },
      OR: [
        { status: { in: ["FAILED", "CANCELED"] }, finishedAt: { lt: settled } },
        {
          status: "READY",
          finishedAt: { lt: new Date(now.getTime() - 60 * 60_000) },
        },
        { status: "EXPIRED" },
      ],
    },
    // NOTE: Without the checkpoint, which can hold a whole zip directory: each row reads its own
    // when it is cleaned, so a page of large cancelled exports is never in memory at once.
    select: {
      id: true,
      orgId: true,
      uuid: true,
      status: true,
      staging: true,
    },
    orderBy: { id: "asc" },
    take: SWEEP_PAGE,
  });
  for (const row of leftovers) {
    cursor.leftovers = row.id;
    const done = await sweepRow(
      row.orgId,
      row.id,
      "clean an export",
      async () => {
        const full = await prisma.export.findUnique({
          where: { id: row.id },
          select: { checkpoint: true },
        });
        await cleanAside(
          { ...row, checkpoint: full?.checkpoint ?? null },
          { zip: row.status !== "READY" },
        );
      },
    );
    if (done) touched += 1;
  }

  // NOTE: An export whose job is gone (dead past its attempts, or lost) would read RUNNING forever.
  const stuck = await db.$queryRaw<Array<{ id: bigint; orgId: bigint }>>`
    SELECT e.id, e.org_id AS "orgId" FROM exports e
    WHERE e.status IN ('PENDING', 'RUNNING')
      AND e.id > ${cursor.stuck}
      AND e.created_at < ${new Date(now.getTime() - 10 * 60_000)}
      AND NOT EXISTS (
        SELECT 1 FROM jobs j
        WHERE j.kind = ${EXPORT_BUILD_KIND} AND j.dedupe_key = 'export:' || e.id::text
          AND j.status IN ('PENDING', 'CLAIMED')
      )
    ORDER BY e.id
    LIMIT ${SWEEP_PAGE}
  `;
  for (const row of stuck) {
    cursor.stuck = row.id;
    const done = await sweepRow(
      row.orgId,
      row.id,
      "fail an export",
      async () => {
        // NOTE: The job is read again under its row lock in the failure's own transaction: an operator
        // retry that brought it back between the page and this write keeps the export alive.
        const failed = await prisma.$transaction(async (tx) => {
          const jobs = await tx.$queryRaw<Array<{ status: string }>>`
            SELECT status FROM jobs
            WHERE kind = ${EXPORT_BUILD_KIND} AND dedupe_key = ${exportBuildKey(row.id)}
            FOR UPDATE
          `;
          if (
            jobs.some((j) => j.status === "PENDING" || j.status === "CLAIMED")
          )
            return null;
          const changed = await tx.export.updateMany({
            where: { id: row.id, status: { in: ["PENDING", "RUNNING"] } },
            data: {
              status: "FAILED",
              error: errorText("build_failed"),
              finishedAt: new Date(),
            },
          });
          return changed.count > 0;
        });
        if (failed) {
          const full = await prisma.export.findUnique({
            where: { id: row.id },
          });
          if (full) announce(full);
        }
      },
    );
    if (done) touched += 1;
  }
  return {
    touched,
    full:
      expired.length === SWEEP_PAGE ||
      leftovers.length === SWEEP_PAGE ||
      stuck.length === SWEEP_PAGE,
  };
}

export function registerExportJobs(): void {
  registerJobHandler(EXPORT_BUILD_KIND, buildExport);
  registerJobHandler(EXPORT_MAIL_KIND, sendReadyMail);
  registerJobHandler(PERSONAL_EXPORT_REQUEST_KIND, sendPersonalExportRequest);
  registerJobHandler(
    PERSONAL_EXPORT_REQUEST_MAIL_KIND,
    sendPersonalExportRequestMail,
  );
  registerJobHandler(EXPORTS_SWEEP_KIND, async (job, { now }) => {
    const { more, cursor } = await sweepExports(now, cursorFrom(job.payload));
    if (!more) return { result: "done" };
    const saved = await saveClaimedPayload(job, {
      cursor: {
        expired: cursor.expired.toString(),
        leftovers: cursor.leftovers.toString(),
        stuck: cursor.stuck.toString(),
      },
    });
    // NOTE: A run that lost its job leaves the next pass to whoever holds it now.
    if (!saved) return { result: "done" };
    return { result: "reschedule", runAt: new Date(Date.now() + 60_000) };
  });
  registerPlanner(planSweep);
}

// NOTE: One function for the life of the module: `registerPlanner` keeps a planner once by its
// identity, so registering the jobs again (the suites do) adds nothing.
async function planSweep({ tx, now }: PlannerContext): Promise<number> {
  const created = await createJobIfAbsent(tx, {
    kind: EXPORTS_SWEEP_KIND,
    dedupeKey: `sweep:${now.toISOString().slice(0, 13)}`,
    runAt: now,
  });
  return created ? 1 : 0;
}
