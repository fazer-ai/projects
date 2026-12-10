// NOTE: fazer-ai/projects#949 (docs/portability.md 4.1). `imports_sweep`, once an hour by its planner:
// - a run left UPLOADING or in REVIEW for 7 days is cancelled, and its objects and its copy of the
//   archive go with it;
// - a run whose apply failed after writing and that nobody resumed or undid for 30 days loses its
//   staging (the copy and the objects), after which only an undo asked within its 2 days goes on;
// - a terminal run that still holds them (a crash between the state change and the delete) has them
//   deleted.
// Each row is acted on in its own organization, and the state it was read in is checked again by the
// write, so a run someone applied in between keeps everything.

import {
  createJobIfAbsent,
  type PlannerContext,
  registerJobHandler,
  registerPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { inOrganizationOf, scanClient } from "@/api/lib/cross-org";
import logger from "@/api/lib/logger";
import prisma from "@/api/lib/prisma";
import { dropOwnedArchive } from "./imports.service";

export const IMPORTS_SWEEP_KIND = "imports_sweep";

const DAY = 24 * 60 * 60_000;
export const ABANDONED_AFTER_MS = 7 * DAY;
export const FAILED_STAGING_KEPT_MS = 30 * DAY;
const PAGE = 100;
// NOTE: past the last address's expiry, the margin a PUT already in flight may still take to land: it
// only has to start before the expiry, and a 5 GB one on a slow link takes hours (Codex r5 on #977).
// Until then each hourly pass deletes the run's objects again.
const PUT_MARGIN_MS = 24 * 60 * 60_000;

// NOTE: Whether nothing can write the run's objects anymore: no upload, or the last address it handed
// out expired, with the margin (Codex r1 on #977). Until then the run is cleaned and kept unstamped, so
// the next pass deletes an object that landed late.
function settled(options: unknown, now: Date): boolean {
  const until = (options as { upload?: { writableUntil?: string } } | null)
    ?.upload?.writableUntil;
  if (!until) return true;
  return new Date(until).getTime() + PUT_MARGIN_MS < now.getTime();
}

async function sweepRow(id: bigint, orgId: bigint, work: () => Promise<void>) {
  try {
    await inOrganizationOf(orgId, work);
    return true;
  } catch (error) {
    logger.warn(
      { err: error, importId: id.toString() },
      "imports: the sweep could not clean a run; the next run tries again",
    );
    return false;
  }
}

export async function sweepImports(now: Date = new Date()): Promise<number> {
  const db = scanClient();
  let touched = 0;
  const abandonedBefore = new Date(now.getTime() - ABANDONED_AFTER_MS);
  const abandoned = await db.import.findMany({
    where: {
      status: { in: ["UPLOADING", "REVIEW"] },
      updatedAt: { lt: abandonedBefore },
    },
    select: { id: true, orgId: true, status: true },
    orderBy: { id: "asc" },
    take: PAGE,
  });
  for (const row of abandoned) {
    const done = await sweepRow(row.id, row.orgId, async () => {
      const changed = await prisma.import.updateMany({
        where: {
          id: row.id,
          status: row.status,
          updatedAt: { lt: abandonedBefore },
        },
        data: { status: "CANCELED", finishedAt: now, error: "abandoned" },
      });
      if (changed.count === 0) return;
      const run = await prisma.import.findUniqueOrThrow({
        where: { id: row.id },
      });
      await dropOwnedArchive(run);
      if (settled(run.options, now))
        await prisma.import.update({
          where: { id: row.id },
          data: { cleanedAt: now },
        });
    });
    if (done) touched += 1;
  }
  const failedBefore = new Date(now.getTime() - FAILED_STAGING_KEPT_MS);
  const leftovers = await db.import.findMany({
    where: {
      cleanedAt: null,
      OR: [
        { status: { in: ["DONE", "CANCELED", "UNDONE"] } },
        { status: "FAILED", appliedAt: null },
        {
          status: "FAILED",
          appliedAt: { not: null },
          finishedAt: { lt: failedBefore },
        },
      ],
    },
    select: { id: true, orgId: true, status: true },
    orderBy: { id: "asc" },
    take: PAGE,
  });
  for (const row of leftovers) {
    const done = await sweepRow(row.id, row.orgId, async () => {
      const run = await prisma.import.findUniqueOrThrow({
        where: { id: row.id },
      });
      if (run.status !== row.status || run.cleanedAt) return;
      if (run.status === "FAILED" && run.appliedAt !== null) {
        // NOTE: a resumable run's staging is claimed before it is deleted, with the whole expiry in the
        // claim: a resume moves the run (and its `updated_at`, which the apply's own claim checks), so
        // the two never both win (Codex r1 on #977). A delete that fails gives the claim back.
        const claimed = await prisma.import.updateMany({
          where: {
            id: row.id,
            status: "FAILED",
            appliedAt: { not: null },
            finishedAt: { lt: failedBefore },
            cleanedAt: null,
          },
          data: { cleanedAt: now },
        });
        if (claimed.count === 0) return;
        try {
          await dropOwnedArchive(run);
        } catch (error) {
          await prisma.import.update({
            where: { id: row.id },
            data: { cleanedAt: null },
          });
          throw error;
        }
        return;
      }
      await dropOwnedArchive(run);
      if (settled(run.options, now))
        await prisma.import.updateMany({
          where: { id: row.id, status: row.status },
          data: { cleanedAt: now },
        });
    });
    if (done) touched += 1;
  }
  return touched;
}

export function registerImportSweep(): void {
  registerJobHandler(IMPORTS_SWEEP_KIND, async (_job, { now }) => {
    await sweepImports(now);
    return { result: "done" };
  });
  registerPlanner(planSweep);
}

// NOTE: One function for the life of the module, so registering again adds no second planner.
async function planSweep({ tx, now }: PlannerContext): Promise<number> {
  const created = await createJobIfAbsent(tx, {
    kind: IMPORTS_SWEEP_KIND,
    dedupeKey: `sweep:${now.toISOString().slice(0, 13)}`,
    runAt: now,
  });
  return created ? 1 : 0;
}
