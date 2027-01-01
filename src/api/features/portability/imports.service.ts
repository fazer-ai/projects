// NOTE: fazer-ai/projects#947 (docs/portability.md 4.1). The run of an import of our own format: created
// from an archive already on the server (`bun import-archive`), parsed by `import_parse` into its plan
// (REVIEW), applied by `import_apply` (APPLYING, then DONE), always in the organization of the run and
// as the person who started it. A run that fails after the apply committed anything stays FAILED with
// its `import_items`, and applying it again finishes it: every write is create-or-skip (4.3), so the
// second pass skips what the first wrote.
//
// Who may start one: any active human member, since the scope is known only once the archive is read.
// The parse then refuses an organization's archive to whoever lacks the admin view (an owner or admin),
// and a personal one goes into its runner's own Pessoal (4.2, fazer-ai/projects#966), so the run is
// theirs alone: applying it again needs the same person. An organization the instance operator
// suspended, one with a deletion scheduled and one already hidden are refused, and a run whose
// organization reaches either state while it waits stops before it writes.

import { randomUUID } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { type Import, Prisma } from "@/../generated/prisma/client";
import {
  createJobIfAbsent,
  type JobHandler,
  type JobResult,
  registerJobHandler,
} from "@/api/features/core/jobs/jobs.service";
import { entitlementsOf } from "@/api/features/plans/plans";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import { runInOrganization } from "@/api/lib/org-context";
import { isOrganizationSuspended } from "@/api/lib/organization-suspension";
import prisma from "@/api/lib/prisma";
import { RestoreRefusedError } from "@/api/lib/restore-error";
import config from "@/config";
import {
  isOrganizationAdmin,
  organizationRoleOf,
} from "@/shared/organizations";
import { readProjectsArchive } from "@/shared/portability/archive";
import { ArchiveError, fileSource, ZipReader } from "@/shared/portability/zip";
import {
  type ExportBackend,
  openStream,
  privateFile,
  removePrefix,
} from "./exports.storage";
import { type ImportPlan, planImport } from "./imports.plan";
import { ImportWriter } from "./imports.writer";

export const IMPORT_PARSE_KIND = "import_parse";
export const IMPORT_APPLY_KIND = "import_apply";
// NOTE: fazer-ai/projects#966. A personal run's apply is a kind of its own, so a replica of a release
// that predates the personal archive (whose writer would ignore the plan's Pessoal) never claims it:
// a process claims only the kinds it has a handler for (docs/jobs.md).
export const IMPORT_APPLY_PERSONAL_KIND = "import_apply_personal";

export type ImportRefusalCode =
  | "not_admin"
  | "not_member"
  | "files_over_quota"
  | "lease_lost"
  | "archive_too_large"
  | "too_many_tasks"
  | "organization_suspended"
  | "organization_deletion_scheduled"
  | "organization_missing"
  | "already_applying"
  | "not_found"
  | "not_resumable"
  | "not_in_review"
  | "mapping_unknown_person"
  | "not_a_member"
  | "export_not_found"
  | "export_other_organization_session_only"
  | "mapping_changed"
  | "mapping_stale"
  | "import_open"
  | "not_cancelable"
  | "personal_project"
  | "personal_archive_shape"
  | "workflow_invalid"
  | "no_projects_source"
  | "archive_changed"
  | "not_uploading"
  | "upload_incomplete"
  | "not_undoable"
  | "already_undoing"
  | "undo_preview_stale"
  | "undo_expired"
  | "parent_invalid"
  | "parent_fixed"
  | "parent_gone";

// NOTE: fazer-ai/projects#949: how long after its apply ends (`finishedAt`) a run may be undone. Past it
// the undo is refused (`undo_expired`); one asked in time and paused goes on whenever it is asked again.
export const UNDO_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

export function undoUntil(run: Pick<Import, "finishedAt">): Date | null {
  return run.finishedAt
    ? new Date(run.finishedAt.getTime() + UNDO_WINDOW_MS)
    : null;
}

export class ImportRefusedError extends Error {
  // NOTE: `detail`: the numbers behind a refusal, for whoever reads it (the CLI prints them).
  constructor(
    readonly code: ImportRefusalCode,
    readonly detail: Record<string, string> | null = null,
  ) {
    super(`import refused: ${code}`);
    this.name = "ImportRefusedError";
  }
}

// NOTE: Why an organization takes no import now: suspended by the operator, a deletion scheduled
// (open, not cancelled, not executed) or already hidden by one.
export async function organizationClosedReason(
  orgId: bigint,
): Promise<ImportRefusalCode | null> {
  if (await isOrganizationSuspended(orgId)) return "organization_suspended";
  const open = await prisma.deletionRequest.findFirst({
    where: {
      orgId,
      subject: "organization",
      canceledAt: null,
      executedAt: null,
    },
    select: { id: true },
  });
  if (open) return "organization_deletion_scheduled";
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { deletedAt: true },
  });
  if (!org) return "organization_missing";
  if (org.deletedAt) return "organization_deletion_scheduled";
  return null;
}

// NOTE: An active human member, and whether they hold the admin view; `scope` known, the rule of
// that scope: an organization's archive needs the admin view.
async function assertMayImport(
  orgId: bigint,
  userId: bigint,
  scope: "organization" | "personal" | null = null,
): Promise<{ isAdmin: boolean }> {
  const closed = await organizationClosedReason(orgId);
  if (closed) throw new ImportRefusedError(closed);
  const person = await prisma.user.findUnique({
    where: { id: userId },
    select: { kind: true, deactivatedAt: true },
  });
  const role = await organizationRoleOf(prisma, orgId, userId);
  if (person?.kind !== "HUMAN" || person.deactivatedAt || role === null)
    throw new ImportRefusedError("not_member");
  const isAdmin = isOrganizationAdmin(role);
  if (scope === "organization" && !isAdmin)
    throw new ImportRefusedError("not_admin");
  return { isAdmin };
}

// NOTE: The same check, for a run whose archive has not arrived yet (an upload).
export async function assertMayImportNow(
  orgId: bigint,
  userId: bigint,
): Promise<void> {
  await assertMayImport(orgId, userId);
}

// NOTE: A run from a file the server can read, which stages nothing in the bucket (4.1); the parse
// job is enqueued with it.
export async function createFileImport(input: {
  orgId: bigint;
  userId: bigint;
  archivePath: string;
  // NOTE: the CLI, which parses in its own process: no parse job is enqueued beside it.
  inline?: boolean;
  // NOTE: Import the rows without the archive's files, the way past files that do not fit the
  // organization's storage (4.6).
  withoutFiles?: boolean;
  // NOTE: fazer-ai/projects#969. The server's own copy of the archive (a run started from an export),
  // which it deletes once nothing needs it; never a file the operator handed the CLI.
  ownedArchive?: boolean;
  // NOTE: the scope when it is known before the archive is read (a run started from an export), so
  // the run is authorized as what it is from its first row (Codex r3 on #973).
  scope?: "organization" | "personal";
}): Promise<bigint> {
  return runInOrganization(input.orgId, input.userId, async () => {
    await assertMayImport(input.orgId, input.userId);
    const size = Bun.file(input.archivePath).size;
    return prisma.$transaction(async (tx) => {
      const run = await tx.import.create({
        data: {
          orgId: input.orgId,
          source: "projects",
          input: "file",
          requestedById: input.userId,
          scope: input.scope ?? null,
          personId: input.scope === "personal" ? input.userId : null,
          status: "PARSING",
          // NOTE: absolute, resolved where the CLI ran, so the server's workers open the same file
          // (Codex r10 on #973).
          archivePath: resolve(input.archivePath),
          archiveSize: BigInt(size),
          options: {
            withoutFiles: input.withoutFiles === true,
            ...(input.ownedArchive && { ownedArchive: true }),
          },
        },
        select: { id: true },
      });
      if (input.inline) return run.id;
      await createJobIfAbsent(tx, {
        kind: IMPORT_PARSE_KIND,
        dedupeKey: `import:${run.id}`,
        orgId: input.orgId,
        payload: { importId: run.id.toString() },
        runAt: new Date(),
      });
      return run.id;
    });
  });
}

async function loadRun(orgId: bigint, importId: bigint) {
  const run = await prisma.import.findFirst({
    where: { id: importId, orgId },
  });
  if (!run) throw new ImportRefusedError("not_found");
  return run;
}

// NOTE: The plan of a run against one read of the destination: the archive read with the limits of
// section 9 (or refused, over the size bound, before it is read at all), and the people mapped by
// e-mail or by hand (`mapping`, 4.5). Writes nothing.
async function planRun(
  orgId: bigint,
  run: { archivePath: string; requestedById: bigint },
  isAdmin: boolean,
  mapping: Record<string, string | null>,
): Promise<{ plan: ImportPlan; scope: "organization" | "personal" | null }> {
  // NOTE: the size of the file as it is now, the one the reader opens, not as it was at the create.
  const archiveBytes = Bun.file(run.archivePath).size;
  // NOTE: An archive over the size bound is refused before it is read at all (section 8).
  if (archiveBytes > config.imports.maxArchiveBytes) {
    // NOTE: a whole plan, empty but for its refusal, so every reader of a plan reads the same shape.
    const refusedPlan: ImportPlan = {
      source: "projects",
      restore: false,
      personal: null,
      files: {
        count: 0,
        bytes: 0,
        usedBytes: "0",
        allowedBytes: null,
        fits: true,
      },
      people: [],
      counts: {},
      viewsSkipped: [],
      losses: [],
      refused: {
        code: "archive_too_large",
        size: archiveBytes,
        limit: config.imports.maxArchiveBytes,
      },
    };
    return { plan: refusedPlan, scope: null };
  }
  const read = await readProjectsArchive(fileSource(run.archivePath), {
    limits: readerLimits(),
  });
  const [org, standard, members, storage, allowed] = await Promise.all([
    prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { uuid: true },
    }),
    prisma.project.count({ where: { orgId, kind: "STANDARD" } }),
    activeHumanMembers(orgId),
    prisma.$queryRaw<Array<{ used: bigint }>>`
      SELECT storage_bytes AS used FROM organizations WHERE id = ${orgId}`,
    entitlementsOf(orgId),
  ]);
  const plan = planImport(read.manifest, read.model, {
    orgUuid: org.uuid,
    recipient: { userId: run.requestedById.toString(), isAdmin },
    archiveBytes,
    limits: config.imports,
    storage: {
      usedBytes: (storage[0]?.used ?? 0n).toString(),
      allowedBytes:
        allowed.storageBytes === null ? null : allowed.storageBytes.toString(),
    },
    hasStandardProject: standard > 0,
    members: members.map((m) => ({
      userId: m.userId.toString(),
      email: m.user.email,
    })),
    mapping,
  });
  return { plan, scope: read.manifest.scope };
}

// NOTE: The people a run may map to: the organization's active human members.
function activeHumanMembers(orgId: bigint) {
  return prisma.organizationMember.findMany({
    where: { orgId, user: { kind: "HUMAN", deactivatedAt: null } },
    select: { userId: true, user: { select: { email: true } } },
  });
}

function mappingOf(raw: unknown): Record<string, string | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>))
    if (value === null || typeof value === "string") out[key] = value;
  return out;
}

// NOTE: The parse: the run's plan (`planRun`), and the run in REVIEW (or FAILED, with the plan's
// refusal). Writes nothing but the row.
export async function parseImport(
  orgId: bigint,
  importId: bigint,
): Promise<ImportPlan | null> {
  const run = await loadRun(orgId, importId);
  if (run.status !== "PARSING")
    return (run.plan as unknown as ImportPlan | null) ?? null;
  if (!run.archivePath) throw new ImportRefusedError("not_found");
  await ensureArchive(run);
  try {
    if (run.requestedById === null) throw new ImportRefusedError("not_found");
    const { isAdmin } = await assertMayImport(orgId, run.requestedById);
    const { plan, scope } = await planRun(
      orgId,
      { archivePath: run.archivePath, requestedById: run.requestedById },
      isAdmin,
      mappingOf(run.mapping),
    );
    // NOTE: only a run still PARSING takes the answer, so a second parse of it never moves a run
    // already in REVIEW or APPLYING.
    await prisma.import.updateMany({
      where: { id: importId, status: "PARSING" },
      data: {
        scope,
        personId: scope === "personal" ? run.requestedById : null,
        plan: plan as never,
        status: plan.refused ? "FAILED" : "REVIEW",
        error: plan.refused ? plan.refused.code : null,
        finishedAt: plan.refused ? new Date() : null,
      },
    });
    return plan;
  } catch (error) {
    await prisma.import.updateMany({
      where: { id: importId, status: "PARSING" },
      data: {
        status: "FAILED",
        error:
          error instanceof Error ? error.message.slice(0, 500) : String(error),
        finishedAt: new Date(),
      },
    });
    throw error;
  }
}

// NOTE: 4.5, fazer-ai/projects#969: the people mapped by hand. Only a run in REVIEW, and only its
// humans (an agent follows its owner), each to an active human member of the organization, or to
// nobody (null). The plan is made again with the mapping, which the apply then reads as it is frozen
// in the plan. `people` adds to the mapping already there.
export async function remapImport(
  orgId: bigint,
  importId: bigint,
  people: Record<string, string | null>,
  actorId: bigint,
): Promise<ImportPlan> {
  const run = await loadRun(orgId, importId);
  if (run.status === "REVIEW") await ensureArchive(run);
  if (run.status !== "REVIEW" || !run.archivePath || run.requestedById === null)
    throw new ImportRefusedError("not_in_review");
  const current = run.plan as unknown as ImportPlan | null;
  const humans = new Set(
    (current?.people ?? [])
      .filter((p) => p.kind === "HUMAN")
      .map((p) => p.sourceId),
  );
  for (const sourceId of Object.keys(people))
    if (!humans.has(sourceId))
      throw new ImportRefusedError("mapping_unknown_person", { sourceId });
  // NOTE: every target of the mapping as it will be, the earlier ones too, is checked against the
  // members now: one who left since is refused, never carried into the new plan (Codex r1 on #969).
  const mapping = { ...mappingOf(run.mapping), ...people };
  const members = new Set(
    (await activeHumanMembers(orgId)).map((m) => m.userId.toString()),
  );
  for (const [sourceId, userId] of Object.entries(mapping))
    if (userId !== null && !members.has(userId))
      throw new ImportRefusedError("not_a_member", { sourceId, userId });
  // NOTE: the plan is made with the authority of whoever maps now (an admin of the organization, for
  // its archive), not of the requester, who may have left or lost the admin view since; the recipient
  // of a personal run is still its person (Codex r1 on #969).
  const { isAdmin } = await assertMayImport(orgId, actorId);
  const { plan, scope } = await planRun(
    orgId,
    { archivePath: run.archivePath, requestedById: run.requestedById },
    isAdmin,
    mapping,
  );
  // NOTE: the archive read again must be the run's kind: a file of another scope at the same path is
  // never saved or shown as this run's plan (Codex r9 on #973).
  if (scope !== null && scope !== run.scope)
    throw new ImportRefusedError("archive_changed");
  // NOTE: a replan refused (a limit lowered since the parse, say) leaves the reviewed plan and its
  // mapping as they were, and answers the refusal (Codex r7 on #973).
  if (plan.refused) {
    const { code, ...rest } = plan.refused;
    throw new ImportRefusedError(
      code,
      Object.fromEntries(
        Object.entries(rest).map(([key, value]) => [key, String(value)]),
      ),
    );
  }
  // NOTE: against the row as it was read, so two mappings at once never drop each other's people: the
  // second is a conflict to send again (Codex r1 on #969).
  const changed = await prisma.import.updateMany({
    where: { id: importId, status: "REVIEW", updatedAt: run.updatedAt },
    data: { mapping, plan: plan as never, error: null },
  });
  if (changed.count === 0) throw new ImportRefusedError("mapping_changed");
  return plan;
}

// NOTE: Moves a run in REVIEW (or one that failed during its apply) to APPLYING and enqueues the apply.
// One run applies per organization at a time (`imports_applying_key`). `inline` is the CLI, which
// applies in its own process right after: it enqueues no job, so a worker never runs the same apply
// beside it (two writers on one run would race on the same keys and one would mark the run FAILED
// while the other still writes).
export async function requestApply(
  orgId: bigint,
  importId: bigint,
  userId: bigint,
  options: { inline?: boolean; parentId?: bigint | null } = {},
): Promise<void> {
  await runInOrganization(orgId, userId, async () => {
    // NOTE: who may apply anything is checked before the id is read, so the answer to a non-member
    // never depends on whether the run exists.
    const { isAdmin } = await assertMayImport(orgId, userId);
    const run = await loadRun(orgId, importId);
    // NOTE: A personal run is its recipient's alone (4.2): anyone else, an admin included, is told
    // there is no such run, as everywhere a Pessoal is concerned.
    // A run whose scope is not known yet (still parsing, or refused before) is its requester's too.
    if (
      (run.scope === "personal" && run.personId !== userId) ||
      (run.scope === null && run.requestedById !== userId)
    )
      throw new ImportRefusedError("not_found");
    // NOTE: an organization's run a member may not apply is, for anyone but its own requester, a run
    // they cannot see: `not_found`, as an unknown id (10.2).
    if (run.scope === "organization" && !isAdmin)
      throw new ImportRefusedError(
        run.requestedById === userId ? "not_admin" : "not_found",
      );
    // NOTE: a queued apply never starts beside another: a run already APPLYING has its job (or the CLI's
    // process) writing it, and only the CLI's `--resume` takes one over (Codex r1 on #969).
    if (!options.inline && run.status === "APPLYING")
      throw new ImportRefusedError("already_applying");
    const resumable =
      run.status === "REVIEW" ||
      (run.status === "FAILED" && run.appliedAt !== null) ||
      run.status === "APPLYING";
    // NOTE: fazer-ai/projects#949: a failed run whose staging the sweep deleted (30 days with no choice)
    // can only be undone, or one being undone.
    const undoing = (run.options as { undo?: unknown } | null)?.undo;
    if (
      !resumable ||
      run.cleanedAt !== null ||
      undoing ||
      !run.plan ||
      (run.plan as unknown as ImportPlan).refused
    )
      throw new ImportRefusedError("not_resumable");
    // NOTE: an apply writes as its plan maps the people, so each member it names must still be one:
    // someone who left since is a mapping to fix in review, never rows written for them, and a partial
    // run waits for them to come back (Codex r4 and r6 on #973).
    {
      const gone = await staleMapping(orgId, run.plan as unknown as ImportPlan);
      if (gone)
        throw new ImportRefusedError("mapping_stale", {
          sourceId: gone.sourceId,
        });
    }
    // NOTE: fazer-ai/projects#976: the shared project the archive's root projects land under, chosen in
    // review (root when none). It is frozen with the run's first write: a resume keeps it, and one that
    // names another is refused, so a run never spreads over two places.
    const stored = parentOf(run);
    let chosen: { id: bigint; number: bigint } | null = null;
    if (options.parentId !== undefined && options.parentId !== null) {
      if (run.scope !== "organization")
        throw new ImportRefusedError("parent_invalid");
      chosen = await usableParent(options.parentId);
      if (!chosen) throw new ImportRefusedError("parent_invalid");
    }
    if (
      run.appliedAt !== null &&
      options.parentId !== undefined &&
      (options.parentId ?? null) !== stored
    )
      throw new ImportRefusedError("parent_fixed");
    // NOTE: An inline apply never starts beside a queued or running apply job of the same run.
    if (options.inline && run.status === "APPLYING") {
      const queued = await prisma.job.findFirst({
        where: {
          orgId,
          kind: { in: [IMPORT_APPLY_KIND, IMPORT_APPLY_PERSONAL_KIND] },
          status: { in: ["PENDING", "CLAIMED"] },
          payload: { path: ["importId"], equals: importId.toString() },
        },
        select: { id: true },
      });
      if (queued) throw new ImportRefusedError("already_applying");
    }
    try {
      await prisma.$transaction(async (tx) => {
        // NOTE: only from the state this request read, so two applies racing, or an apply racing a
        // cancellation, move the run once and the loser enqueues nothing.
        const moved = await tx.import.updateMany({
          // NOTE: and from the plan this request checked: a mapping saved meanwhile is a conflict, never
          // a plan the caller did not see (Codex r3 on #973).
          where: { id: importId, status: run.status, updatedAt: run.updatedAt },
          data: {
            status: "APPLYING",
            error: null,
            finishedAt: null,
            // NOTE: the number beside the id, which is what the wire names a project by.
            ...(run.appliedAt === null
              ? {
                  options: {
                    ...((run.options as Record<string, unknown> | null) ?? {}),
                    parentId: chosen?.id.toString() ?? null,
                    parentNumber: chosen?.number.toString() ?? null,
                  },
                }
              : {}),
          },
        });
        if (moved.count === 0) throw new ImportRefusedError("already_applying");
        if (options.inline) return;
        await createJobIfAbsent(tx, {
          kind:
            run.scope === "personal"
              ? IMPORT_APPLY_PERSONAL_KIND
              : IMPORT_APPLY_KIND,
          dedupeKey: `import-apply:${importId}:${Date.now()}`,
          orgId,
          payload: { importId: importId.toString() },
          runAt: new Date(),
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      )
        throw new ImportRefusedError("already_applying");
      throw error;
    }
  });
}

// NOTE: the destination parent a run stored at its apply (`options.parentId`), null for the root.
export function parentOf(
  run: Pick<Import, "options">,
  field: "parentId" | "parentNumber" = "parentId",
): bigint | null {
  const raw = (run.options as Record<string, unknown> | null)?.[field];
  return typeof raw === "string" && /^\d+$/.test(raw) ? BigInt(raw) : null;
}

// NOTE: a shared project of the organization (the transaction's) that a project may go under: not an
// Inbox, not in the trash, not merged into another. An admin sees every one, private ones included,
// which is who applies an organization's run.
async function usableParent(id: bigint) {
  return prisma.project.findFirst({
    where: { id, kind: "STANDARD", deletedAt: null, mergedIntoId: null },
    select: { id: true, number: true },
  });
}

// NOTE: the first person of the plan mapped to someone who is no longer an active human member. Only
// the people the plan names are read (Codex r8 on #973).
async function staleMapping(orgId: bigint, plan: ImportPlan) {
  const named = [
    ...new Set(
      plan.people.flatMap((p) => (p.userId === null ? [] : [p.userId])),
    ),
  ];
  if (named.length === 0) return null;
  const members = new Set(
    (
      await prisma.organizationMember.findMany({
        where: {
          orgId,
          userId: { in: named.map(BigInt) },
          user: { kind: "HUMAN", deactivatedAt: null },
        },
        select: { userId: true },
      })
    ).map((m) => m.userId.toString()),
  );
  return (
    plan.people.find((p) => p.userId !== null && !members.has(p.userId)) ?? null
  );
}

// NOTE: The apply. The mapping and the restore decision are the plan's, frozen at the parse, so a
// resumed apply does not change its mind because its own first attempt created STANDARD projects.
// NOTE: `lease`: the job's claim, renewed by the handler; once lost (the reaper handed the job to another
// replica), the writer stops at its next guard, so two applies never write the same run.
export async function applyImport(
  orgId: bigint,
  importId: bigint,
  lease: { lost: boolean } = { lost: false },
) {
  const run = await loadRun(orgId, importId);
  if (run.status !== "APPLYING") return null;
  const plan = run.plan as unknown as ImportPlan | null;
  if (!plan || !run.archivePath || run.requestedById === null)
    throw new ImportRefusedError("not_resumable");
  // NOTE: an archive this replica cannot read ends the run FAILED, never APPLYING with no worker, which
  // would hold every later apply of the organization (Codex r2 on #977).
  try {
    await ensureArchive(run);
  } catch (error) {
    await prisma.import.updateMany({
      where: { id: importId, status: "APPLYING" },
      data: {
        status: "FAILED",
        error: "archive_unreadable",
        finishedAt: new Date(),
      },
    });
    throw error;
  }
  const withoutFiles =
    (run.options as { withoutFiles?: unknown } | null)?.withoutFiles === true;
  const closed = await organizationClosedReason(orgId);
  if (closed) {
    await prisma.import.update({
      where: { id: importId },
      data: { status: "FAILED", error: closed, finishedAt: new Date() },
    });
    // NOTE: refused before its first write, the run cannot be resumed, so its copy goes (Codex r4 on
    // #973); one that wrote keeps it for the resume after a reactivation.
    if (run.appliedAt === null || (await ownerGone(run)))
      await dropOwnedArchive(run).catch((cleanup) =>
        logger.warn({ err: cleanup, importId }, "import archive left on disk"),
      );
    return null;
  }
  // NOTE: whether this run has written, or may have: from here a failure keeps the archive for the resume.
  let wrote = run.appliedAt !== null;
  try {
    // NOTE: A personal run writes into its person's Pessoal, so that person must still be an active
    // member when the apply starts, and before each phase (the guard below), not only when it was asked.
    const recipient = run.scope === "personal" ? run.personId : null;
    // NOTE: the membership check reads the organization's closure too, so a personal run needs only it.
    const stillMember = async () => {
      if (recipient !== null)
        await assertMayImport(orgId, recipient, "personal");
    };
    const guard = async () => {
      if (lease.lost) throw new ImportRefusedError("lease_lost");
      if (recipient !== null) return stillMember();
      const reason = await organizationClosedReason(orgId);
      if (reason) throw new ImportRefusedError(reason);
    };
    await stillMember();
    // NOTE: the job may wait after the request checked the mapping: a member who left meanwhile sends
    // an unstarted run back to review, so no rows are written for them (Codex r5 on #973). A personal
    // run whose own person left was refused just above.
    const stale = await staleMapping(orgId, plan);
    if (stale && run.appliedAt === null) {
      // NOTE: only while the run is still its person's: an erasure that moved it to the tombstone
      // meanwhile leaves nobody to review it, so it fails and its copy goes (Codex r8 on #973).
      const back = await prisma.import.updateMany({
        where: {
          id: importId,
          status: "APPLYING",
          appliedAt: null,
          personId: run.personId,
        },
        data: { status: "REVIEW", error: "mapping_stale", startedAt: null },
      });
      if (back.count === 1) return null;
      throw new ImportRefusedError("not_member");
    }
    // NOTE: a run that wrote part of its rows fails here and keeps its copy, writing nothing more for
    // someone who left (Codex r6 on #973).
    if (stale)
      throw new ImportRefusedError("mapping_stale", {
        sourceId: stale.sourceId,
      });
    // NOTE: fazer-ai/projects#976: the parent chosen in review went to the trash (or was merged) while
    // the job waited: an unstarted run goes back to review to choose again, one that wrote fails, and
    // the writer checks it again under a lock before each root project.
    const parentId = parentOf(run);
    if (parentId !== null && !(await usableParent(parentId))) {
      if (run.appliedAt === null) {
        const back = await prisma.import.updateMany({
          where: { id: importId, status: "APPLYING", appliedAt: null },
          data: { status: "REVIEW", error: "parent_gone", startedAt: null },
        });
        if (back.count === 1) return null;
      }
      throw new ImportRefusedError("parent_gone");
    }
    // NOTE: the limits in force now, not the parse's: the size before the archive is opened again, the
    // task count before anything is written.
    const size = Bun.file(run.archivePath).size;
    if (size > config.imports.maxArchiveBytes)
      throw new ImportRefusedError("archive_too_large", {
        size: size.toString(),
        limit: config.imports.maxArchiveBytes.toString(),
      });
    const read = await readProjectsArchive(fileSource(run.archivePath), {
      limits: readerLimits(),
    });
    const zip = await ZipReader.open(
      fileSource(run.archivePath),
      readerLimits(),
    );
    if (read.model.tasks.length > config.imports.maxTasks)
      throw new ImportRefusedError("too_many_tasks", {
        count: read.model.tasks.length.toString(),
        limit: config.imports.maxTasks.toString(),
      });
    // NOTE: 4.6: the files must fit the storage as it is now, not as the parse saw it (an upload since may
    // have taken the room, or a removal freed it); the apply refuses unless asked to leave them out.
    // The total is the archive's own, read again here, so a plan from before the field still has one.
    const fileBytes = read.model.attachments.reduce(
      (sum, a) => sum + (a.exact?.size ?? 0),
      0,
    );
    if (fileBytes > 0 && !withoutFiles) {
      const room = await storageRoom(orgId, fileBytes);
      if (room)
        throw new ImportRefusedError("files_over_quota", {
          fileBytes: fileBytes.toString(),
          usedBytes: room.used.toString(),
          allowedBytes: room.allowed.toString(),
        });
    }

    const org = await prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { uuid: true },
    });
    await prisma.import.update({
      where: { id: importId },
      data: {
        appliedAt: run.appliedAt ?? new Date(),
        startedAt: run.startedAt ?? new Date(),
      },
    });
    wrote = true;
    const writer = new ImportWriter(
      {
        orgId,
        importId,
        importerId: run.requestedById,
        orgUuid: org.uuid,
        withoutFiles,
        parentId,
      },
      read.model,
      plan,
      () => new Date(),
      guard,
    );
    const report = await writer.run(zip);
    report.losses.unshift(...plan.losses);
    await prisma.import.update({
      where: { id: importId },
      data: {
        status: "DONE",
        report: report as never,
        finishedAt: new Date(),
      },
    });
    // NOTE: a finished run needs its archive no more: the server's own copy goes (Codex r1 on #969).
    // A refusal of the disk is logged, never turned into a failure of a run that wrote everything.
    await dropOwnedArchive(run).catch((error) =>
      logger.warn({ err: error, importId }, "import archive left on disk"),
    );
    return report;
  } catch (error) {
    // NOTE: a run that lost its job's claim is another replica's now: it is not this one's to fail.
    if (error instanceof ImportRefusedError && error.code === "lease_lost")
      throw error;
    // NOTE: a run that cannot be resumed keeps no copy of its archive: one refused before it wrote
    // anything, and a personal one whose person's account was erased, whatever stopped it. A person who
    // only left the organization, or was deactivated, may come back and resume it (Codex r3, r4, r8 and
    // r9 on #973).
    const ended = !wrote || (await ownerGone(run));
    await prisma.import.update({
      where: { id: importId },
      data: {
        status: "FAILED",
        // NOTE: a refusal keeps its numbers (the storage's at the apply, say), so the run says why
        // whichever way it was applied.
        error:
          error instanceof ImportRefusedError
            ? error.detail
              ? `${error.code} ${JSON.stringify(error.detail)}`
              : error.code
            : error instanceof Error
              ? error.message.slice(0, 500)
              : String(error),
        finishedAt: new Date(),
      },
    });
    if (ended)
      await dropOwnedArchive(run).catch((cleanup) =>
        logger.warn({ err: cleanup, importId }, "import archive left on disk"),
      );
    throw error;
  }
}

// NOTE: a personal run whose person's account was erased: nobody can resume it. The erasure leaves the
// run on its tombstone, a deactivated row with no address; a deactivation alone is reversible, so a
// deactivated person keeps the copy for the resume (Codex r8 on #973).
async function ownerGone(
  run: Pick<Import, "scope" | "personId">,
): Promise<boolean> {
  if (run.scope !== "personal") return false;
  if (run.personId === null) return true;
  const person = await prisma.user.findUnique({
    where: { id: run.personId },
    select: { deactivatedAt: true, email: true },
  });
  return (
    person === null || (person.deactivatedAt !== null && person.email === null)
  );
}

// NOTE: The server's own copy of a run's archive (`options.ownedArchive`), deleted when the run no
// longer needs it: done, cancelled, or refused before its apply. A file the CLI was given stays.
// NOTE: fazer-ai/projects#949 (Codex r1 on #977). An uploaded run's archive is the server's own file on
// the replica that completed it; another replica (a mapping, a queued apply) copies it again from the
// bucket, checked against the length and hash the completion recorded, so every reader opens the same
// bytes. A file already there is used as it is.
export async function ensureArchive(
  run: Pick<Import, "archivePath" | "options">,
): Promise<void> {
  if (!run.archivePath || (await Bun.file(run.archivePath).exists())) return;
  const upload = (
    run.options as {
      upload?: {
        backend?: ExportBackend;
        key?: string;
        copied?: { size: number; sha256: string; key?: string };
      };
    } | null
  )?.upload;
  if (upload?.backend !== "bucket" || !upload.key || !upload.copied) return;
  const stream = await openStream("bucket", upload.copied.key ?? upload.key);
  if (!stream) return;
  const part = `${run.archivePath}.${randomUUID()}.part`;
  // NOTE: a partial copy never stays behind, whichever way the copy ends (Codex r2 on #977).
  try {
    await privateFile(part);
    const writer = Bun.file(part).writer();
    const hash = new Bun.CryptoHasher("sha256");
    let size = 0;
    try {
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > upload.copied.size) break;
        hash.update(chunk);
        await writer.write(chunk);
      }
    } finally {
      await writer.end();
    }
    if (
      size !== upload.copied.size ||
      hash.digest("hex") !== upload.copied.sha256
    )
      throw new ImportRefusedError("archive_changed");
    await rename(part, run.archivePath);
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

// NOTE: `bucket: false` for the organization's purge, which deletes the bucket's objects itself, from its
// own list and outside its transaction.
export async function dropOwnedArchive(
  run: Pick<Import, "archivePath" | "options">,
  { bucket = true }: { bucket?: boolean } = {},
) {
  const options = run.options as {
    ownedArchive?: unknown;
    upload?: { backend?: ExportBackend; prefix?: unknown };
  } | null;
  if (options?.ownedArchive === true && run.archivePath)
    await rm(run.archivePath, { force: true });
  // NOTE: fazer-ai/projects#949. An uploaded run's objects, everything under `imports/<uuid>/`, on the
  // store it was created on.
  const upload = options?.upload;
  if (
    upload &&
    (upload.backend === "dir" || (bucket && upload.backend === "bucket")) &&
    typeof upload.prefix === "string" &&
    upload.prefix.startsWith("imports/")
  )
    await removePrefix(upload.backend, upload.prefix);
}

// NOTE: Section 9: the total the archive may inflate to is twice the configured archive bound.
function readerLimits() {
  return { maxTotalBytes: 2 * config.imports.maxArchiveBytes };
}

// NOTE: null when `bytes` fit the storage now; otherwise its usage and ceiling, for the refusal.
async function storageRoom(
  orgId: bigint,
  bytes: number,
): Promise<{ used: bigint; allowed: bigint } | null> {
  // NOTE: through a client, which reads the plan as committed now, never the 30-second cache.
  const { storageBytes: allowed } = await entitlementsOf(
    orgId,
    prisma as never,
  );
  if (allowed === null) return null;
  const [row] = await prisma.$queryRaw<Array<{ used: bigint }>>`
    SELECT storage_bytes AS used FROM organizations WHERE id = ${orgId}`;
  const used = row?.used ?? 0n;
  return used + BigInt(bytes) <= allowed ? null : { used, allowed };
}

function payloadId(raw: unknown): bigint | null {
  const value = (raw as { importId?: unknown } | null)?.importId;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  return BigInt(value);
}

// NOTE: the run is FAILED with the reason and nothing is left to retry, so a reason that is no refusal (of
// the archive, or of what the person asked) is the app's own failure and is reported here: by the jobs, and
// by a request that parses the archive while the person waits.
export function brokeRun(error: unknown, importId: bigint, kind: string): void {
  if (
    error instanceof ImportRefusedError ||
    error instanceof RestoreRefusedError ||
    error instanceof ArchiveError
  )
    return;
  logger.error(
    { err: error, importId: importId.toString() },
    "import: the run failed",
  );
  reportError(error, { route: kind, lost: true });
}

export function registerImportJobs() {
  registerJobHandler(IMPORT_PARSE_KIND, async (job): Promise<JobResult> => {
    const id = payloadId(job.payload);
    if (!id || job.orgId == null)
      return { result: "fail", error: "bad payload" };
    const orgId = job.orgId;
    await runInOrganization(orgId, null, async () => {
      try {
        await parseImport(orgId, id);
      } catch (error) {
        brokeRun(error, id, IMPORT_PARSE_KIND);
      }
    });
    return { result: "done" };
  });
  const apply: JobHandler = async (job, context): Promise<JobResult> => {
    const id = payloadId(job.payload);
    if (!id || job.orgId == null)
      return { result: "fail", error: "bad payload" };
    const orgId = job.orgId;
    // NOTE: an apply can outlast the claim's TTL (the archive read, every file), so it renews the claim
    // while it runs, as the export does, and stops when a renewal finds the job is no longer its own.
    const lease = { lost: false };
    const timer = setInterval(
      () => {
        context
          .keepAlive?.()
          .then((held) => {
            if (held === false) lease.lost = true;
          })
          .catch(() => {});
      },
      Math.min(60_000, Math.floor(config.jobs.claimTtlMs / 3)),
    );
    try {
      await runInOrganization(orgId, null, async () => {
        try {
          await applyImport(orgId, id, lease);
        } catch (error) {
          // NOTE: The run is FAILED with what it wrote kept; applying it again finishes it.
          brokeRun(error, id, IMPORT_APPLY_KIND);
        }
      });
    } finally {
      clearInterval(timer);
    }
    return { result: "done" };
  };
  registerJobHandler(IMPORT_APPLY_KIND, apply);
  registerJobHandler(IMPORT_APPLY_PERSONAL_KIND, apply);
}
