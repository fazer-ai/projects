// NOTE: fazer-ai/projects#677 (docs/portability.md 3.1, 3.2, 3.4 and 10). The exports as the routes
// and the tools see them: asking for one, listing, reading, cancelling and the download. One service
// for REST and MCP. Every read and write that names an export authorizes against that export, never
// only against the scope: a personal export belongs to its person alone (no owner or admin opens it),
// an organization's to whoever holds its admin view now. Anyone else gets the 404 of an export that
// does not exist.

import { type Export, Prisma } from "@/../generated/prisma/client";
import { cancelJob, upsertJob } from "@/api/features/core/jobs/jobs.service";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import { sendToUser } from "@/api/features/realtime/realtime.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import type { Principal } from "@/api/lib/auth";
import { requestLocale } from "@/api/lib/i18n";
import {
  type OffsetPage,
  offsetPage,
  readPageSize,
} from "@/api/lib/offset-page";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { parseId } from "@/shared/ids";
import { EXPORTS_PAGE_SIZE } from "@/shared/page-limits";
import type { ExportScopeName } from "./exports.snapshot";
import {
  type ExportBackend,
  exportBackend,
  localPath,
  objectExists,
  presignZip,
  sameLocation,
} from "./exports.storage";

export const EXPORT_BUILD_KIND = "export_build";
export const EXPORT_TTL_MS = 7 * 24 * 60 * 60_000;
export const EXPORT_STATUSES = [
  "PENDING",
  "RUNNING",
  "READY",
  "FAILED",
  "EXPIRED",
  "CANCELED",
] as const;
export const EXPORT_SCOPES = ["organization", "personal"] as const;

export class ExportNotFoundError extends Error {
  constructor() {
    super("export not found");
    this.name = "ExportNotFoundError";
  }
}

// NOTE: The organization's export needs the admin view (3.2): a session of an owner or admin, or a key
// with the `admin` scope whose owner is one. A `read,write` key is a 403, never a narrower export.
export class ExportForbiddenError extends Error {
  // NOTE: The scope asked for, so the refusal says what that export needs: the organization's needs an
  // owner or admin with the admin scope, a personal one a credential with write.
  constructor(readonly scope: ExportScopeName) {
    super(
      scope === "personal"
        ? "a personal export needs a credential with the write scope"
        : "the organization's export needs an owner or admin with the admin scope",
    );
    this.name = "ExportForbiddenError";
  }
}

// NOTE: A cancel of an export that already finished.
export class ExportFinishedError extends Error {
  constructor() {
    super("the export already finished");
    this.name = "ExportFinishedError";
  }
}

export const exportBuildKey = (id: bigint) => `export:${id}`;

const REQUESTER_SELECT = {
  id: true,
  handle: true,
  name: true,
  kind: true,
} as const;

// NOTE: What a read of an export loads: every column but the build's checkpoint (the zip's directory,
// the manifest's file list, the multipart state), which a page polling every five seconds has no use
// for, and the requester.
const ROW_SHAPE = {
  include: { requestedBy: { select: REQUESTER_SELECT } },
  omit: { checkpoint: true },
} as const;

type ExportRow = Omit<Export, "checkpoint"> & {
  requestedBy: {
    id: bigint;
    handle: string;
    name: string | null;
    kind: "HUMAN" | "AGENT";
  } | null;
};

// NOTE: An archive kept in a bucket the instance no longer has cannot be served, so it offers no
// download anywhere (the page, REST, MCP) instead of a link that ends in an error.
export function reachable(row: Pick<ExportRow, "staging">): boolean {
  const staging = row.staging as {
    backend?: ExportBackend;
    location?: string;
  } | null;
  const backend = staging?.backend ?? exportBackend();
  if (backend === "bucket" && exportBackend() !== "bucket") return false;
  return sameLocation(staging);
}

export function exportView(row: ExportRow, now = new Date()) {
  const downloadable =
    row.status === "READY" &&
    row.expiresAt !== null &&
    row.expiresAt > now &&
    reachable(row);
  return {
    id: row.id.toString(),
    scope: row.scope,
    status: row.status,
    includeAttachments: row.includeAttachments,
    requestedBy: row.requestedBy
      ? {
          id: row.requestedBy.id.toString(),
          handle: row.requestedBy.handle,
          name: row.requestedBy.name,
          kind: row.requestedBy.kind,
        }
      : null,
    fileName: row.fileName,
    size: row.size === null ? null : Number(row.size),
    counts: (row.counts as Record<string, number> | null) ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    // NOTE: The app's route, never the bucket's: it checks the caller again and redirects to a link of
    // five minutes (3.4).
    downloadUrl: downloadable ? `/api/v1/exports/${row.id}/download` : null,
  };
}

export type ExportView = ReturnType<typeof exportView>;

// NOTE: For an agent over MCP the same view: `downloadUrl` is the app's route (made absolute by the
// tool), which an API key opens; an OAuth client cannot, and the person downloads on the page (10.3).
function agentView(row: ExportRow, now = new Date()): ExportView {
  return exportView(row, now);
}

// NOTE: Whether this credential may start an export of this scope (3.2, 10.2): the organization's
// takes the admin view (a session of an owner or admin, or an `admin` key whose owner is one), the
// personal one the `write` scope. The scopes of a key are independent, so this is the archive's rule,
// not the HTTP verb's: an `admin`-only key starts and reads the organization's, a `read`-only key none.
function mayStart(principal: Principal, scope: ExportScopeName) {
  if (scope === "organization") return viewerOf(principal).isAdmin;
  return principal.scopes.includes("write");
}

// NOTE: Whether this credential may open an export: one that may start the same export now, and, for a
// personal one, the person whose Pessoal it is.
function mayOpen(
  principal: Principal,
  row: Pick<Export, "scope" | "personId" | "orgId">,
) {
  if (row.orgId !== principal.orgId) return false;
  if (!mayStart(principal, row.scope)) return false;
  if (row.scope === "personal")
    return (
      row.personId !== null && row.personId === visibilityUserIdOf(principal)
    );
  return true;
}

export function assertMayStart(principal: Principal, scope: ExportScopeName) {
  if (!mayStart(principal, scope)) throw new ExportForbiddenError(scope);
}

export function announce(row: Pick<Export, "orgId" | "personId" | "id">) {
  if (row.personId === null) return;
  sendToUser(row.orgId, row.personId, {
    type: "exports.changed",
    exportId: row.id.toString(),
  });
}

// NOTE: `client` is the caller's transaction when there is one (an MCP write runs inside the
// idempotency ledger's), so the row, its job and the recorded answer commit together; the announcement
// then waits for that commit (`afterCommit`).
export async function startExport(
  principal: Principal,
  input: { scope: ExportScopeName; includeAttachments?: boolean },
  options: {
    client?: TransactionClient;
    afterCommit?: (work: () => void) => void;
  } = {},
): Promise<{ export: ExportView; created: boolean }> {
  assertMayStart(principal, input.scope);
  const requestedById = principal.user.id;
  const personId = visibilityUserIdOf(principal);
  const unfinished = (db: TransactionClient | typeof prisma) =>
    db.export.findFirst({
      where: {
        orgId: principal.orgId,
        scope: input.scope,
        requestedById,
        status: { in: ["PENDING", "RUNNING"] },
      },
      ...ROW_SHAPE,
    });
  // NOTE: One export not yet finished per organization, scope and requester (3.1): asking again while
  // one runs answers that one. The insert is ON CONFLICT DO NOTHING against the partial unique index,
  // so of two requests at once the loser waits for the winner's commit, inserts nothing and reads the
  // winner's row, and the caller's transaction (the MCP ledger's) stays usable.
  const create = async (
    tx: TransactionClient,
  ): Promise<{ row: ExportRow; created: boolean }> => {
    // NOTE: A loser whose winner already ended (cancelled or done) before the re-read finds no row
    // and decides again: the next insert can go through. Each statement sees the latest commits.
    for (let attempt = 0; attempt < 3; attempt++) {
      const decided = await decide(tx);
      if (decided) return decided;
    }
    throw new Error("exports: could not settle the export to start");
  };
  const decide = async (tx: TransactionClient) => {
    const existing = await unfinished(tx);
    if (existing) return { row: existing, created: false };
    const inserted = await tx.export.createMany({
      data: {
        orgId: principal.orgId,
        scope: input.scope,
        requestedById,
        requestedKeyId: principal.keyId,
        requestedOauthClientId: principal.oauthClientId ?? null,
        requestedOauthResource: principal.oauthClientId
          ? principal.via === "MCP"
            ? "MCP"
            : "REST"
          : null,
        personId,
        includeAttachments: input.includeAttachments ?? true,
        locale: requestLocale(),
      },
      skipDuplicates: true,
    });
    const row = await unfinished(tx);
    if (!row) return null;
    if (inserted.count === 0) return { row, created: false };
    await upsertJob(tx, {
      kind: EXPORT_BUILD_KIND,
      dedupeKey: exportBuildKey(row.id),
      payload: { exportId: row.id.toString() },
      runAt: new Date(),
      orgId: principal.orgId,
    });
    return { row, created: true };
  };
  const { row, created } = options.client
    ? await create(options.client)
    : await prisma.$transaction(create);
  if (created) {
    if (options.client)
      (options.afterCommit ?? ((work) => work()))(() => announce(row));
    else announce(row);
  }
  return { export: exportView(row), created };
}

export { EXPORTS_PAGE_SIZE } from "@/shared/page-limits";

export interface ExportListOptions {
  forAgent?: boolean;
  page?: number;
  pageSize?: number;
  // NOTE: one scope's exports only; both when absent.
  scope?: ExportScopeName;
  // NOTE: false leaves out the expired ones: marked EXPIRED by the sweep, or READY past `expiresAt`
  // before the sweep ran. Absent or true lists them, as the list did before it paged.
  expired?: boolean;
  now?: Date;
}

// NOTE: The exports the caller may open, newest first, a page at a time by number (fazer-ai/projects#957,
// docs/pagination.md), so an export the ready e-mail points at is reachable however many came after
// it (#905). A page past the end answers the last one.
export async function listExports(
  principal: Principal,
  options: ExportListOptions = {},
): Promise<Omit<OffsetPage<ExportView>, "items"> & { data: ExportView[] }> {
  const personId = visibilityUserIdOf(principal);
  const now = options.now ?? new Date();
  const pageSize = readPageSize(options.pageSize, EXPORTS_PAGE_SIZE);
  const scopes = [
    ...(mayStart(principal, "personal")
      ? [{ scope: "personal" as const, personId }]
      : []),
    ...(mayStart(principal, "organization")
      ? [{ scope: "organization" as const }]
      : []),
  ].filter((entry) => !options.scope || entry.scope === options.scope);
  // NOTE: no scope this caller may read is no row, answered without a query: an empty `OR` is never
  // trusted to mean "nothing" (Codex r3 on #971).
  if (scopes.length === 0)
    return { data: [], total: 0, page: 1, pageSize, totalPages: 0 };
  const where: Prisma.ExportWhereInput = {
    orgId: principal.orgId,
    OR: scopes,
    ...(options.expired === false
      ? {
          NOT: {
            OR: [
              { status: "EXPIRED" as const },
              { status: "READY" as const, expiresAt: { lte: now } },
            ],
          },
        }
      : {}),
  };
  // NOTE: the count and the page from one snapshot, so one answer never holds more rows than its
  // total says (Codex r5 on #971).
  const { items, ...page } = await prisma.$transaction(
    (tx) =>
      offsetPage({
        page: options.page,
        pageSize,
        count: () => tx.export.count({ where }),
        read: (window) =>
          tx.export.findMany({
            where,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            ...window,
            ...ROW_SHAPE,
          }),
      }),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  return {
    data: items.map((row) =>
      options.forAgent ? agentView(row, now) : exportView(row, now),
    ),
    ...page,
  };
}

async function openRow(
  principal: Principal,
  rawId: string,
): Promise<ExportRow> {
  const id = parseId(rawId);
  if (id === null) throw new ExportNotFoundError();
  const row = await prisma.export.findFirst({
    where: { id, orgId: principal.orgId },
    ...ROW_SHAPE,
  });
  if (!row || !mayOpen(principal, row)) throw new ExportNotFoundError();
  return row;
}

export async function getExport(
  principal: Principal,
  rawId: string,
  options: { forAgent?: boolean } = {},
): Promise<ExportView> {
  const row = await openRow(principal, rawId);
  return options.forAgent ? agentView(row) : exportView(row);
}

export async function cancelExport(
  principal: Principal,
  rawId: string,
): Promise<ExportView> {
  const row = await openRow(principal, rawId);
  const updated = await prisma.$transaction(async (tx) => {
    // NOTE: The job's row first, as a build run's fenced writes take it (FOR SHARE, then the export),
    // so a cancel racing a checkpoint or the READY write waits for it instead of deadlocking.
    await tx.$queryRaw`
      SELECT id FROM jobs
      WHERE kind = ${EXPORT_BUILD_KIND} AND dedupe_key = ${exportBuildKey(row.id)}
      FOR UPDATE
    `;
    const changed = await tx.export.updateMany({
      where: { id: row.id, status: { in: ["PENDING", "RUNNING"] } },
      data: { status: "CANCELED", finishedAt: new Date() },
    });
    if (changed.count === 0) throw new ExportFinishedError();
    await cancelJob(tx, EXPORT_BUILD_KIND, exportBuildKey(row.id));
    return tx.export.findUniqueOrThrow({
      where: { id: row.id },
      ...ROW_SHAPE,
    });
  });
  announce(updated);
  return exportView(updated);
}

export type ExportDownload =
  | { kind: "redirect"; url: string }
  | { kind: "file"; path: string; fileName: string };

// NOTE: The download (3.4): the caller is checked again, the export must be READY and not expired,
// and the answer is a GET of five minutes on the bucket, or the file itself with no bucket.
export async function downloadExport(
  principal: Principal,
  rawId: string,
): Promise<ExportDownload> {
  const row = await openRow(principal, rawId);
  const now = new Date();
  if (
    row.status !== "READY" ||
    !row.storageKey ||
    !row.expiresAt ||
    row.expiresAt <= now ||
    !reachable(row)
  )
    throw new ExportNotFoundError();
  const backend =
    (row.staging as { backend?: ExportBackend } | null)?.backend ??
    exportBackend();
  const fileName = row.fileName ?? `${row.uuid}.zip`;
  if (backend === "dir") {
    if (!(await objectExists("dir", row.storageKey)))
      throw new ExportNotFoundError();
    return { kind: "file", path: localPath(row.storageKey), fileName };
  }
  return {
    kind: "redirect",
    url: presignZip(row.storageKey, fileName, row.expiresAt, now),
  };
}
