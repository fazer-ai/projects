import { Prisma } from "@/../generated/prisma/client";
import {
  activitiesLast,
  recordActivities,
  recordActivity,
} from "@/api/features/core/activity/activity.service";
import {
  type ProjectChange,
  type ProjectViewer,
  projectAudiences,
  visibleWhere,
} from "@/api/features/tasks/projects/projects.service";
import {
  listStatuses,
  replaceStatuses,
  STATUS_SORT_STEP,
  type StatusDetail,
  type StatusInput,
} from "@/api/features/tasks/statuses/statuses.service";
import {
  applyProjectRemap,
  planProjectRemap,
  type StatusRemap,
  type TaskActor,
  type TaskChange,
  withAudiences,
} from "@/api/features/tasks/tasks/tasks.service";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { WORKFLOW_NAME_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: Workflows (docs/data-model.md): an ordered list of statuses that projects point at. Anyone
// with write access creates one (from scratch it starts as a copy of the default workflow's list, or
// as a copy of the one named); who may CHANGE one is whoever it cannot surprise: an admin, or the
// owner of every project using it, so a person never renames or removes a status in someone else's
// project. A workflow nobody uses affects nobody, so any writer may change it. The default workflow
// is an admin's alone, since every root project lands on it.

export class WorkflowNotFoundError extends Error {
  constructor() {
    super("workflow not found");
    this.name = "WorkflowNotFoundError";
  }
}

export class WorkflowForbiddenError extends Error {
  constructor() {
    super("workflow is not this caller's to change");
    this.name = "WorkflowForbiddenError";
  }
}

export type WorkflowRule =
  | "name_blank"
  | "workflow_in_use"
  | "default_workflow";

export class WorkflowRuleError extends Error {
  constructor(readonly rule: WorkflowRule) {
    super(`workflow rule violated: ${rule}`);
    this.name = "WorkflowRuleError";
  }
}

export interface WorkflowDetail {
  id: string;
  name: string;
  isDefault: boolean;
  statuses: StatusDetail[];
  // NOTE: how many projects use it, the ones this reader cannot see included (a count gives away no
  // title), and the ones this reader sees, by title, to tell two workflows apart on a screen.
  projectCount: number;
  projects: Array<{ id: string; title: string }>;
  // NOTE: whether THIS reader may rename it, change its statuses or delete it.
  canEdit: boolean;
}

function normalizeName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new WorkflowRuleError("name_blank");
  return trimmed.slice(0, WORKFLOW_NAME_MAX_LENGTH);
}

async function canEditWorkflow(
  db: TransactionClient | typeof prisma,
  viewer: ProjectViewer,
  workflow: { id: bigint; isDefault: boolean },
): Promise<boolean> {
  if (viewer.isAdmin) return true;
  if (workflow.isDefault) return false;
  const foreign = await db.project.count({
    where: {
      workflowId: workflow.id,
      OR: [{ ownerId: null }, { ownerId: { not: viewer.visibleAs } }],
    },
  });
  return foreign === 0;
}

async function detailOf(
  db: TransactionClient | typeof prisma,
  viewer: ProjectViewer,
  workflow: { id: bigint; name: string; isDefault: boolean },
): Promise<WorkflowDetail> {
  const [statuses, projectCount, projects, canEdit] = await Promise.all([
    listStatuses(workflow.id, db as TransactionClient),
    db.project.count({ where: { workflowId: workflow.id, deletedAt: null } }),
    db.project.findMany({
      where: {
        AND: [
          { workflowId: workflow.id, mergedIntoId: null },
          visibleWhere(viewer),
        ],
      },
      select: { number: true, title: true },
      orderBy: [{ title: "asc" }, { id: "asc" }],
    }),
    canEditWorkflow(db, viewer, workflow),
  ]);
  return {
    id: workflow.id.toString(),
    name: workflow.name,
    isDefault: workflow.isDefault,
    statuses,
    projectCount,
    // NOTE: by number, the project's id on the wire (S4b).
    projects: projects.map((p) => ({
      id: p.number.toString(),
      title: p.title,
    })),
    canEdit,
  };
}

const WORKFLOW_SELECT = { id: true, name: true, isDefault: true } as const;

export async function listWorkflows(
  viewer: ProjectViewer,
): Promise<WorkflowDetail[]> {
  const rows = await prisma.taskWorkflow.findMany({
    where: { orgId: viewer.orgId },
    select: WORKFLOW_SELECT,
    orderBy: [{ isDefault: "desc" }, { name: "asc" }, { id: "asc" }],
  });
  return Promise.all(rows.map((row) => detailOf(prisma, viewer, row)));
}

export async function getWorkflow(
  viewer: ProjectViewer,
  id: bigint,
  client?: TransactionClient,
): Promise<WorkflowDetail> {
  const db = client ?? prisma;
  const row = await db.taskWorkflow.findFirst({
    where: { id, orgId: viewer.orgId },
    select: WORKFLOW_SELECT,
  });
  if (!row) throw new WorkflowNotFoundError();
  return detailOf(db, viewer, row);
}

// NOTE: The workflow row locked for a change, and the change refused unless this caller may make it.
// Locked FOR UPDATE so a project moving onto it meanwhile (which share-locks it) waits, and the
// "owner of every project using it" read below stays true until this commits.
async function lockEditable(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
): Promise<{ id: bigint; name: string; isDefault: boolean }> {
  const rows = await tx.$queryRaw<
    Array<{ id: bigint; name: string; isDefault: boolean }>
  >`SELECT "id", "name", "is_default" AS "isDefault" FROM "task_workflows" WHERE "id" = ${id} AND "org_id" = ${viewer.orgId} FOR UPDATE`;
  const row = rows[0];
  if (!row) throw new WorkflowNotFoundError();
  if (!(await canEditWorkflow(tx, viewer, row))) {
    throw new WorkflowForbiddenError();
  }
  return row;
}

export async function createWorkflow(
  input: { name: string; copyFromId?: bigint },
  actor: TaskActor,
  tx: TransactionClient,
): Promise<WorkflowDetail> {
  const name = normalizeName(input.name);
  // NOTE: share-locked, so a delete of the source (FOR UPDATE in `lockEditable`) or a replacement of
  // its statuses cannot run between finding it and copying its list: a copy of nothing would be a
  // workflow with no default and no DONE status (Codex r2 on #580).
  const sources = await tx.$queryRaw<Array<{ id: bigint }>>`
    SELECT "id" FROM "task_workflows"
    WHERE "org_id" = ${actor.viewer.orgId} AND ${input.copyFromId === undefined ? Prisma.sql`"is_default"` : Prisma.sql`"id" = ${input.copyFromId}`}
    FOR SHARE
  `;
  const source = sources[0];
  if (!source) throw new WorkflowNotFoundError();
  const statuses = await tx.taskStatus.findMany({
    where: { workflowId: source.id },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    select: { name: true, category: true, color: true, isDefault: true },
  });
  const created = await tx.taskWorkflow.create({
    data: {
      name,
      orgId: actor.viewer.orgId,
      statuses: {
        // NOTE: a status takes its workflow's organization through the composite key (S2c).
        create: statuses.map((status, index) => ({
          ...status,
          sortOrder: STATUS_SORT_STEP * (index + 1),
        })),
      },
    },
    select: WORKFLOW_SELECT,
  });
  const detail = await detailOf(tx, actor.viewer, created);
  await recordActivity(tx, {
    orgId: actor.viewer.orgId,
    entityType: "WORKFLOW",
    entityId: created.id,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: "workflow.created",
    after: {
      name,
      ...(input.copyFromId !== undefined && {
        copiedFromId: input.copyFromId.toString(),
      }),
    },
  });
  return detail;
}

export async function renameWorkflow(
  id: bigint,
  name: string,
  actor: TaskActor,
  tx: TransactionClient,
): Promise<WorkflowDetail> {
  const next = normalizeName(name);
  const row = await lockEditable(tx, actor.viewer, id);
  if (row.name !== next) {
    await tx.taskWorkflow.update({ where: { id }, data: { name: next } });
    await recordActivity(tx, {
      orgId: actor.viewer.orgId,
      entityType: "WORKFLOW",
      entityId: id,
      actorId: actor.viewer.userId,
      actorVia: actor.via,
      action: "workflow.updated",
      before: { name: row.name },
      after: { name: next },
    });
  }
  return getWorkflow(actor.viewer, id, tx);
}

// NOTE: `replaceStatuses` with this caller's right to change the workflow checked first, under the
// workflow's lock. Its own rules (a default, a DONE status, a status in use kept and not moved
// across DONE) are the same as for the default workflow's `PUT /statuses`.
export async function replaceWorkflowStatuses(
  id: bigint,
  entries: readonly StatusInput[],
  actor: TaskActor,
  tx: TransactionClient,
  changes: TaskChange[],
): Promise<WorkflowDetail> {
  await lockEditable(tx, actor.viewer, id);
  await replaceStatuses(id, entries, actor, tx, changes);
  return getWorkflow(actor.viewer, id, tx);
}

export async function deleteWorkflow(
  id: bigint,
  actor: TaskActor,
  tx: TransactionClient,
): Promise<void> {
  const row = await lockEditable(tx, actor.viewer, id);
  if (row.isDefault) throw new WorkflowRuleError("default_workflow");
  if ((await tx.project.count({ where: { workflowId: id } })) > 0) {
    throw new WorkflowRuleError("workflow_in_use");
  }
  await tx.taskStatus.deleteMany({ where: { workflowId: id } });
  await tx.taskWorkflow.delete({ where: { id } });
  await recordActivity(tx, {
    orgId: actor.viewer.orgId,
    entityType: "WORKFLOW",
    entityId: id,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: "workflow.deleted",
    before: { name: row.name },
  });
}

export interface ProjectWorkflowChange {
  projectId: string;
  workflowId: string;
  // NOTE: where each status in use goes; with `dryRun` nothing was written.
  remap: StatusRemap[];
  applied: boolean;
}

// NOTE: Puts a project on another workflow, moving every task of it (the trash included) to a status
// of the new one (`planProjectRemap`). Only who may manage the project (its owner, or an admin) may;
// the workflow itself needs no right of the caller, since pointing at a list changes nothing in it.
// `dryRun` answers the plan and writes nothing, which is what the screen shows before asking.
// NOTE: Whether the viewer may put `projectId` on a workflow: a project it sees (404 otherwise, the
// rule of every project route) that it owns, or any as an admin (403). The routes and the MCP tool
// call it in their `prepare`, BEFORE the idempotency ledger, so a replay is authorized for the
// credential asking now and never answers a plan recorded by a broader one (Codex r1 on #580);
// `setProjectWorkflow` checks again under the project's lock.
// NOTE: A workflow recorded for another credential, answered to `viewer`: its `projects` narrowed
// to the ones `viewer` sees. For a replay's preimage, which cannot be read again (Codex r2 on #580).
export async function workflowSeenBy(
  viewer: ProjectViewer,
  recorded: WorkflowDetail,
): Promise<WorkflowDetail> {
  const numbers = recorded.projects.map((project) => BigInt(project.id));
  const seen = new Set(
    (
      await prisma.project.findMany({
        where: {
          AND: [
            { orgId: viewer.orgId, number: { in: numbers } },
            visibleWhere(viewer),
          ],
        },
        select: { number: true },
      })
    ).map((project) => project.number.toString()),
  );
  return {
    ...recorded,
    projects: recorded.projects.filter((project) => seen.has(project.id)),
  };
}

export async function requireProjectManageable(
  viewer: ProjectViewer,
  projectId: bigint,
  client?: TransactionClient,
): Promise<void> {
  const project = await (client ?? prisma).project.findFirst({
    where: {
      AND: [{ id: projectId, mergedIntoId: null }, visibleWhere(viewer)],
    },
    select: { ownerId: true },
  });
  if (!project) throw new ProjectForWorkflowNotFoundError();
  if (project.ownerId !== viewer.visibleAs && !viewer.isAdmin) {
    throw new WorkflowForbiddenError();
  }
}

export async function setProjectWorkflow(
  input: { projectId: bigint; workflowId: bigint; dryRun: boolean },
  actor: TaskActor,
  tx: TransactionClient,
  changes: TaskChange[],
  // NOTE: the project changed, with who may hear of it, for `projects.changed` after the commit.
  announced: ProjectChange[],
): Promise<ProjectWorkflowChange> {
  const { viewer } = actor;
  const projects = await tx.$queryRaw<
    Array<{
      id: bigint;
      number: bigint;
      ownerId: bigint | null;
      workflowId: bigint;
    }>
  >`SELECT "id", "number", "owner_id" AS "ownerId", "workflow_id" AS "workflowId" FROM "projects" WHERE "id" = ${input.projectId} FOR UPDATE`;
  const visible = await tx.project.findFirst({
    where: {
      AND: [{ id: input.projectId, mergedIntoId: null }, visibleWhere(viewer)],
    },
    select: { id: true },
  });
  const project = projects[0];
  if (!project || !visible) throw new ProjectForWorkflowNotFoundError();
  if (project.ownerId !== viewer.visibleAs && !viewer.isAdmin) {
    throw new WorkflowForbiddenError();
  }
  const target = await tx.$queryRaw<Array<{ id: bigint }>>`
    SELECT "id" FROM "task_workflows" WHERE "id" = ${input.workflowId} AND "org_id" = ${viewer.orgId} FOR SHARE
  `;
  if (!target[0]) throw new WorkflowNotFoundError();
  const ctx = {
    tx,
    actorId: viewer.userId,
    actorVia: actor.via,
    orgId: viewer.orgId,
  };
  const remap = await planProjectRemap(input.projectId, input.workflowId, ctx);
  const result = {
    projectId: project.number.toString(),
    workflowId: input.workflowId.toString(),
    remap,
    applied: false,
  };
  if (input.dryRun || project.workflowId === input.workflowId) return result;
  await activitiesLast(tx, async () => {
    const taskActivities = await applyProjectRemap(input.projectId, remap, ctx);
    await tx.project.update({
      where: { id: input.projectId },
      data: { workflowId: input.workflowId },
    });
    const moved = [...new Set(taskActivities.map((a) => a.entityId as bigint))];
    const audience = (await projectAudiences(tx, [input.projectId])).get(
      input.projectId,
    );
    if (audience) {
      announced.push({
        projectId: input.projectId,
        action: "updated",
        audience,
      });
    }
    changes.push(
      ...(await withAudiences(
        tx,
        moved.map((taskId) => ({
          taskId,
          projectId: input.projectId,
          action: "updated" as const,
        })),
      )),
    );
    await recordActivities(tx, [
      {
        orgId: viewer.orgId,
        entityType: "PROJECT",
        entityId: input.projectId,
        actorId: viewer.userId,
        actorVia: actor.via,
        action: "project.updated",
        before: { workflowId: project.workflowId.toString() },
        after: { workflowId: input.workflowId.toString() },
      },
      ...taskActivities,
    ]);
  });
  return { ...result, applied: true };
}

export class ProjectForWorkflowNotFoundError extends Error {
  constructor() {
    super("project not found");
    this.name = "ProjectForWorkflowNotFoundError";
  }
}
