// NOTE: fazer-ai/projects#969 (docs/portability.md 10.2 and 10.3). The import runs as REST and MCP see
// them: started from an export already on the server, read, mapped by hand, applied (or resumed) and
// cancelled, every route authorized against the run itself. A personal run is its person's alone, with
// the `write` scope. An organization's is open to whoever holds the admin view now (a session of an
// owner or admin, or an `admin` key whose owner is one), and anyone else gets the 404 of a run that does not
// exist, owners and admins included for someone else's personal run. The archive's upload is P7c, so
// the only input here is an export of this organization the caller may download (3.2).

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Import, Prisma } from "@/../generated/prisma/client";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import type { Principal } from "@/api/lib/auth";
import { idOfNumber } from "@/api/lib/entity-numbers";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import { organizationsOf } from "@/api/lib/request-organization";
import config from "@/config";
import { parseId } from "@/shared/ids";
import { isOrganizationAdmin } from "@/shared/organizations";
import { reachable } from "./exports.service";
import {
  type ExportBackend,
  exportBackend,
  openStream,
  privateFile,
} from "./exports.storage";
import type { ImportPlan } from "./imports.plan";
import {
  brokeRun,
  createFileImport,
  dropOwnedArchive,
  IMPORT_PARSE_KIND,
  ImportRefusedError,
  organizationClosedReason,
  parentOf,
  parseImport,
  remapImport,
  requestApply,
  undoUntil,
} from "./imports.service";

export type ImportScopeName = "organization" | "personal";

// NOTE: A credential that may not start an import of this scope: a `read,write` key for an
// organization's archive, a key without `write` for a personal one. A 403, as for the export.
export class ImportForbiddenError extends Error {
  constructor(readonly scope: ImportScopeName) {
    super(`import forbidden: ${scope}`);
    this.name = "ImportForbiddenError";
  }
}

export function mayStartScope(principal: Principal, scope: ImportScopeName) {
  return mayStart(principal, scope);
}

function mayStart(principal: Principal, scope: ImportScopeName) {
  if (scope === "organization") return viewerOf(principal).isAdmin;
  return principal.scopes.includes("write");
}

// NOTE: Whether this credential may open the run: the rule of its scope, and for a personal one, the
// person whose Pessoal it is. A run whose scope is not known yet is its requester's.
function mayOpen(
  principal: Principal,
  run: Pick<Import, "orgId" | "scope" | "personId" | "requestedById">,
) {
  if (run.orgId !== principal.orgId) return false;
  const person = visibilityUserIdOf(principal);
  if (run.scope === null) return run.requestedById === person;
  if (!mayStart(principal, run.scope)) return false;
  if (run.scope === "personal") return run.personId === person;
  return true;
}

// NOTE: The runs this credential may open, as one filter, so the list never reads one it may not.
function openableWhere(principal: Principal): Prisma.ImportWhereInput {
  const person = visibilityUserIdOf(principal);
  const or: Prisma.ImportWhereInput[] = [
    { scope: null, requestedById: person },
  ];
  if (mayStart(principal, "personal"))
    or.push({ scope: "personal", personId: person });
  if (mayStart(principal, "organization")) or.push({ scope: "organization" });
  return { orgId: principal.orgId, OR: or };
}

// NOTE: what a run's error may say to its reader: a refusal of the import, by its code (and its
// numbers), never the text of an unexpected exception, which stays in the server's log (Codex r2 on
// #969).
const PUBLIC_REFUSALS = new Set([
  "not_admin",
  "not_member",
  "files_over_quota",
  "archive_too_large",
  "too_many_tasks",
  "organization_suspended",
  "organization_deletion_scheduled",
  "organization_missing",
  "personal_project",
  "personal_archive_shape",
  "workflow_invalid",
  "no_projects_source",
  "mapping_stale",
  // NOTE: fazer-ai/projects#976: the parent chosen in review went to the trash before the apply.
  "parent_gone",
  // NOTE: a run the sweep cancelled after 7 days untouched (Codex r8 on #977).
  "abandoned",
]);

function publicError(error: string | null): string | null {
  if (error === null) return null;
  // NOTE: a refusal stored by the parse is the error's message, `import refused: <code>` (Codex r5 on
  // #973); anything else keeps only a known first word.
  const refused = /^import refused: (\w+)$/.exec(error)?.[1];
  const code = refused ?? error.split(" ")[0] ?? "";
  if (!PUBLIC_REFUSALS.has(code)) return "import_failed";
  return refused ?? error;
}

export function importView(run: Import) {
  return {
    id: run.id.toString(),
    status: run.status,
    source: run.source,
    scope: run.scope,
    // NOTE: whether the apply restores the archive's files, which the plan's counts do not say (Codex r5).
    withoutFiles:
      (run.options as { withoutFiles?: unknown } | null)?.withoutFiles === true,
    // NOTE: fazer-ai/projects#976: the shared project the archive's root projects go under, frozen at
    // the apply; null for the organization's root (and before the apply).
    parentId: parentOf(run, "parentNumber")?.toString() ?? null,
    requestedById: run.requestedById?.toString() ?? null,
    error: publicError(run.error),
    plan: (run.plan as unknown as ImportPlan | null) ?? null,
    report: run.report ?? null,
    createdAt: run.createdAt.toISOString(),
    appliedAt: run.appliedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    // NOTE: whether an apply would take the run again: one that failed after writing, with its staging
    // still here (the sweep drops it after 30 days) and no undo asked (Codex r6 on #977).
    resumable:
      run.status === "FAILED" &&
      run.appliedAt !== null &&
      run.cleanedAt === null &&
      undoViewOf(run.options) === null,
    // NOTE: fazer-ai/projects#949. An undo asked: running, or paused (its requester lost the right, or
    // the organization stopped taking it), when a new request goes on from where it stopped.
    undo: undoViewOf(run.options),
    // NOTE: fazer-ai/projects#949: until when an undo may be asked, two days after the apply ended; null
    // while the run has nothing to undo.
    undoUntil:
      run.scope !== null &&
      (run.status === "DONE" ||
        (run.status === "FAILED" && run.appliedAt !== null))
        ? (undoUntil(run)?.toISOString() ?? null)
        : null,
  };
}

function undoViewOf(options: unknown) {
  const undo = (
    options as {
      undo?: {
        at?: string;
        paused?: string;
        removed?: Record<string, number>;
        left?: Record<string, number>;
      };
    } | null
  )?.undo;
  if (!undo || typeof undo.at !== "string") return null;
  return {
    requestedAt: undo.at,
    paused: undo.paused ?? null,
    removed: undo.removed ?? {},
    left: undo.left ?? {},
  };
}

export type ImportView = ReturnType<typeof importView>;

// NOTE: `change`: a route that changes the run (map, apply, cancel). A run whose scope is not known
// yet is read by its requester with any credential, and changed only with `write` (Codex r1 on #969).
export async function openRun(
  principal: Principal,
  rawId: string,
  options: { change?: boolean } = {},
): Promise<Import> {
  const id = parseId(rawId);
  if (id === null) throw new ImportRefusedError("not_found");
  const run = await prisma.import.findFirst({
    where: { id, orgId: principal.orgId },
  });
  if (
    !run ||
    !mayOpen(principal, run) ||
    (options.change &&
      run.scope === null &&
      !principal.scopes.includes("write"))
  )
    throw new ImportRefusedError("not_found");
  return run;
}

// NOTE: Where the server keeps the archive of a run started from an export: its own copy, under
// EXPORTS_DIR (the operator's volume), since the export expires in seven days and a run may be resumed
// after that.
function archivePathFor(name: string) {
  // NOTE: absolute, so a resume or a cleanup run from another directory finds the same file (Codex r9).
  return resolve(config.exports.dir, "imports", `${name}.zip`);
}

// NOTE: The export a run starts from, and whether the person may read it there as the export's own
// rule says (an organization's needs an owner or admin of ITS organization). In the caller's
// organization by default. Another organization of the person, named by its address, is the way an
// archive moves between two organizations of the same instance, and only for a browser session: a key
// and an OAuth grant act in their own organization and never read another's data.
// NOTE: the build's checkpoint can hold the whole zip directory, and a lookup never needs it (Codex
// r12 on #973).
const EXPORT_OMIT = { checkpoint: true } as const;

async function findExport(
  principal: Principal,
  person: bigint,
  exportId: bigint,
  organization: string | undefined,
) {
  if (organization === undefined) {
    const row = await prisma.export.findFirst({
      where: { id: exportId, orgId: principal.orgId },
      omit: EXPORT_OMIT,
    });
    return row && { ...row, mayRead: true };
  }
  if (principal.keyId !== null || (principal.oauthClientId ?? null) !== null)
    throw new ImportRefusedError("export_other_organization_session_only");
  const source = (await organizationsOf(person)).find(
    (o) => o.slug === organization && !o.suspended,
  );
  if (!source) return null;
  const sourceId = BigInt(source.id);
  const row = await runInOrganization(sourceId, person, () =>
    prisma.export.findFirst({
      where: { id: exportId, orgId: sourceId },
      omit: EXPORT_OMIT,
    }),
  );
  return (
    row && {
      ...row,
      mayRead: row.scope === "personal" || isOrganizationAdmin(source.role),
    }
  );
}

// NOTE: Whether this credential may start a run from that export, read now: what MCP's `prepare` asks
// on every call, a replay included, so a replay never answers a credential the export's plan is not
// for (Codex r1 on #977).
export async function authorizeExportStart(
  principal: Principal,
  input: { exportId: string; organization?: string },
) {
  const exportId = parseId(input.exportId);
  if (exportId === null) throw new ImportRefusedError("export_not_found");
  const person = visibilityUserIdOf(principal);
  const row = await findExport(principal, person, exportId, input.organization);
  if (!row || (row.scope === "personal" && row.personId !== person))
    throw new ImportRefusedError("export_not_found");
  if (!row.mayRead || !mayStart(principal, row.scope))
    throw new ImportForbiddenError(row.scope);
  return { row, person };
}

// NOTE: A run from an export the caller may download now (READY, not expired, reachable): the archive
// is copied, the run created and parsed in the same call, so it answers with its plan (REVIEW) or its
// refusal (FAILED). The scope is the export's, checked before anything is
// copied: an organization's archive needs the admin view, a personal one `write` and its own person.
export async function startImportFromExport(
  principal: Principal,
  input: { exportId: string; organization?: string; withoutFiles?: boolean },
): Promise<ImportView> {
  const { row, person } = await authorizeExportStart(principal, input);
  await refuseIfWaiting(principal, person);
  const now = new Date();
  if (
    row.status !== "READY" ||
    !row.storageKey ||
    !row.expiresAt ||
    row.expiresAt <= now ||
    !reachable(row)
  )
    throw new ImportRefusedError("export_not_found");
  const backend =
    (row.staging as { backend?: ExportBackend } | null)?.backend ??
    exportBackend();
  // NOTE: an export over the archive bound is refused by its recorded size before a byte is copied,
  // and the copy stops at the bound whatever the size said (Codex r1 on #969).
  const limit = config.imports.maxArchiveBytes;
  if (row.size !== null && row.size > BigInt(limit))
    throw new ImportRefusedError("archive_too_large", {
      size: row.size.toString(),
      limit: limit.toString(),
    });
  // NOTE: a destination that cannot take the run refuses before the copy, not after it (Codex r5 on
  // #973); the creation checks again for a closure that lands during the copy.
  const closed = await organizationClosedReason(principal.orgId);
  if (closed) throw new ImportRefusedError(closed);
  const stream = await openStream(backend, row.storageKey);
  if (!stream) throw new ImportRefusedError("export_not_found");
  const path = archivePathFor(randomUUID());
  await privateFile(path);
  let id: bigint | null = null;
  try {
    // NOTE: the writer closes whichever way the copy ends, a source that fails midway included (Codex
    // r6 on #973).
    const writer = Bun.file(path).writer();
    // NOTE: the copy is the export that was authorized, byte for byte: its sha256 is the READY row's, or
    // the run is not created (Codex r13 on #973).
    const hash = new Bun.CryptoHasher("sha256");
    try {
      let copied = 0;
      for await (const chunk of stream) {
        copied += chunk.length;
        hash.update(chunk);
        if (copied > limit)
          throw new ImportRefusedError("archive_too_large", {
            size: `>${limit}`,
            limit: limit.toString(),
          });
        // NOTE: awaited, so the disk's backpressure and a failed write reach the copy (Codex r12).
        await writer.write(chunk);
      }
    } finally {
      await writer.end();
    }
    if (row.sha256 && hash.digest("hex") !== row.sha256)
      throw new ImportRefusedError("export_not_found");
    id = await createFileImport({
      orgId: principal.orgId,
      userId: person,
      archivePath: path,
      inline: true,
      withoutFiles: input.withoutFiles,
      ownedArchive: true,
      scope: row.scope,
    });
    try {
      await parseImport(principal.orgId, id);
    } catch (error) {
      // NOTE: the run is FAILED with the reason, which the answer carries.
      brokeRun(error, id, IMPORT_PARSE_KIND);
    }
    const run = await prisma.import.findUniqueOrThrow({ where: { id } });
    // NOTE: only a parse that failed: a run someone applied meanwhile, and that failed after writing,
    // keeps its copy for the resume (Codex r10 on #973).
    if (run.status === "FAILED" && run.appliedAt === null)
      await dropOwnedArchive(run);
    return importView(run);
  } catch (error) {
    // NOTE: once the run exists its state decides about the archive (a run in REVIEW needs it), so
    // only a failure before it was created removes the copy here (Codex r2 on #969).
    if (id === null) await rm(path, { force: true });
    throw error;
  }
}

// NOTE: one run waiting per person and organization: each holds a whole copy of an archive (or the
// upload of one) until it is applied or cancelled (Codex r2 on #969). The waiting run is named only to
// a credential that may open it (Codex r7 on #973).
export async function refuseIfWaiting(principal: Principal, person: bigint) {
  const open = await prisma.import.findFirst({
    where: {
      orgId: principal.orgId,
      requestedById: person,
      status: { in: ["UPLOADING", "PARSING", "REVIEW"] },
    },
    select: {
      id: true,
      orgId: true,
      scope: true,
      personId: true,
      requestedById: true,
    },
  });
  if (open)
    throw new ImportRefusedError(
      "import_open",
      mayOpen(principal, open) ? { importId: open.id.toString() } : null,
    );
}

export async function listImports(principal: Principal): Promise<ImportView[]> {
  const rows = await prisma.import.findMany({
    where: openableWhere(principal),
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return rows.map(importView);
}

// NOTE: fazer-ai/projects#976. While a run applies, how many rows it has written so far, which the
// screen shows as its progress; a count, not a share, since rows found already here are skipped and
// never counted.
export async function getImport(
  principal: Principal,
  rawId: string,
): Promise<ImportView & { progress: { written: number } | null }> {
  const run = await openRun(principal, rawId);
  const progress =
    run.status === "APPLYING"
      ? {
          written: await prisma.importItem.count({
            where: { importId: run.id },
          }),
        }
      : null;
  return { ...importView(run), progress };
}

export async function mapImportPeople(
  principal: Principal,
  rawId: string,
  people: Record<string, string | null>,
): Promise<ImportView> {
  const run = await openRun(principal, rawId, { change: true });
  // NOTE: a run is mapped once its scope is known, by whoever may open it as that scope (Codex r2 on
  // #969): one still parsing was authorized as its requester's alone.
  if (run.scope === null) throw new ImportRefusedError("not_in_review");
  await remapImport(
    principal.orgId,
    run.id,
    people,
    visibilityUserIdOf(principal),
  );
  return importView(
    await prisma.import.findUniqueOrThrow({ where: { id: run.id } }),
  );
}

// NOTE: Applies a run in REVIEW, or resumes one that failed after its apply wrote anything. The apply
// itself is the job's (`import_apply`, or `import_apply_personal` for a personal run).
export async function applyImportRun(
  principal: Principal,
  rawId: string,
  input: { parentId?: string | null } = {},
): Promise<ImportView> {
  const run = await openRun(principal, rawId, { change: true });
  if (run.scope === null) throw new ImportRefusedError("not_resumable");
  // NOTE: the parent is named by its number in the organization, as every project on the wire; one that
  // does not parse, or names nothing here, is one that is not there.
  let parentId: bigint | null | undefined;
  if (input.parentId === undefined || input.parentId === null)
    parentId = input.parentId;
  else {
    parentId = await idOfNumber(
      "project",
      principal.orgId,
      input.parentId.replace(/^#+/, ""),
    );
    if (parentId === null) throw new ImportRefusedError("parent_invalid");
  }
  await requestApply(principal.orgId, run.id, visibilityUserIdOf(principal), {
    parentId,
  });
  return importView(
    await prisma.import.findUniqueOrThrow({ where: { id: run.id } }),
  );
}

// NOTE: Cancels a run nothing was written by: still parsing, in review, or refused before its apply.
// Its copy of the archive goes with it.
export async function cancelImport(
  principal: Principal,
  rawId: string,
): Promise<ImportView> {
  const run = await openRun(principal, rawId, { change: true });
  const changed = await prisma.import.updateMany({
    where: {
      id: run.id,
      // NOTE: the scope it was authorized as: a run whose parse ended meanwhile is read again first.
      scope: run.scope,
      OR: [
        { status: { in: ["UPLOADING", "PARSING", "REVIEW"] } },
        { status: "FAILED", appliedAt: null },
      ],
    },
    data: { status: "CANCELED", finishedAt: new Date() },
  });
  if (changed.count === 0) throw new ImportRefusedError("not_cancelable");
  await dropOwnedArchive(run);
  return importView(
    await prisma.import.findUniqueOrThrow({ where: { id: run.id } }),
  );
}
