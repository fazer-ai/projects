import { Type } from "@sinclair/typebox";
import { activitiesLast } from "@/api/features/core/activity/activity.service";
import {
  IdArg,
  requireProjectToolId,
  requireToolId,
} from "@/api/features/mcp/tools/args";
import { defineTool, writeClient } from "@/api/features/mcp/tools/define";
import { publishStatusesChange } from "@/api/features/realtime/realtime.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import { actorOf } from "@/api/features/tasks/tasks/tasks.service";
import {
  createWorkflow,
  deleteWorkflow,
  getWorkflow,
  listWorkflows,
  ProjectForWorkflowNotFoundError,
  renameWorkflow,
  replaceWorkflowStatuses,
  requireProjectManageable,
  setProjectWorkflow,
  type WorkflowDetail,
  WorkflowNotFoundError,
  workflowSeenBy,
} from "@/api/features/tasks/workflows/workflows.service";
import {
  STATUS_NAME_MAX_LENGTH,
  WORKFLOW_NAME_MAX_LENGTH,
} from "@/shared/text-limits";

const WORKFLOW_SHAPE =
  "{ id, name, isDefault, statuses: [{ id, workflowId, name, category, color, sortOrder, isDefault }], projectCount, projects: [{ id, title }] (the ones you see), canEdit (whether you may rename it or change its statuses: an admin, or the owner of every project using it; one no project uses, anyone) }";

const notFound = () => new WorkflowNotFoundError();

const StatusEntryArg = Type.Object(
  {
    id: Type.Optional(
      IdArg("An existing status of this workflow, to keep it."),
    ),
    name: Type.String({ minLength: 1, maxLength: STATUS_NAME_MAX_LENGTH }),
    category: Type.Union(
      [
        Type.Literal("BACKLOG"),
        Type.Literal("TODO"),
        Type.Literal("IN_PROGRESS"),
        Type.Literal("DONE"),
        Type.Literal("CANCELED"),
      ],
      { description: "DONE completes a task; CANCELED closes it uncompleted." },
    ),
    color: Type.Optional(
      Type.Union([Type.String({ pattern: "^#[0-9a-fA-F]{6}$" }), Type.Null()]),
    ),
    isDefault: Type.Optional(
      Type.Boolean({
        description: "Exactly one, open: where a new task lands.",
      }),
    ),
    externalId: Type.Optional(
      Type.Union([Type.String({ maxLength: 200 }), Type.Null()], {
        description:
          "The status's id in another system. Left out it is cleared, so pass the one workflows_list shows to keep it.",
      }),
    ),
  },
  { additionalProperties: false },
);

const WORKFLOWS_LIST = defineTool({
  name: "workflows_list",
  description: `Every workflow, the default one first. A project's tasks take the statuses of its workflow (projects_tree and project_get show each project's workflowId; task_create and task_update refuse a status of another workflow). Each: ${WORKFLOW_SHAPE}. Same answer as GET /api/v1/workflows.`,
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => ({
    data: await listWorkflows(viewerOf(principal)),
  }),
});

const WORKFLOW_CREATE = defineTool({
  name: "workflow_create",
  description: `Create a workflow with a copy of the statuses of copyFromId (a project's workflowId duplicates that project's statuses), or of the default workflow. No project uses it yet: project_set_workflow puts one on it. Returns { created }, ${WORKFLOW_SHAPE}.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    name: Type.String({ minLength: 1, maxLength: WORKFLOW_NAME_MAX_LENGTH }),
    copyFromId: Type.Optional(IdArg("The workflow whose statuses to copy.")),
  }),
  prepare: async (args) => ({
    copyFromId:
      args.copyFromId === undefined
        ? undefined
        : requireToolId(args.copyFromId, notFound),
  }),
  handler: async (args, context) => ({
    created: await createWorkflow(
      { name: args.name, copyFromId: context.prepared.copyFromId },
      actorOf(context.principal),
      writeClient(context),
    ),
  }),
  // NOTE: `projects` and `canEdit` are the reader's: a replay answers them for the credential
  // asking now, never the recorded ones (Codex r1 on #580).
  present: async (recorded, { principal }) => {
    const created = recorded.created as { id: string };
    return {
      created: await getWorkflow(viewerOf(principal), BigInt(created.id)),
    };
  },
});

const WORKFLOW_UPDATE = defineTool({
  name: "workflow_update",
  description: `Rename a workflow and/or replace its whole list of statuses (in order; an entry with id keeps that status, one without creates a status, one left out is deleted). The list needs one open default and a DONE status, and a status tasks use can be neither removed nor moved into or out of DONE. Refused (forbidden) unless canEdit. Returns { before, after }, ${WORKFLOW_SHAPE}.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    workflowId: IdArg("The workflow."),
    name: Type.Optional(
      Type.String({ minLength: 1, maxLength: WORKFLOW_NAME_MAX_LENGTH }),
    ),
    statuses: Type.Optional(
      Type.Array(StatusEntryArg, { minItems: 1, maxItems: 100 }),
    ),
  }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.workflowId, notFound);
    return { id, before: await getWorkflow(viewerOf(principal), id) };
  },
  handler: async (args, context) => {
    const tx = writeClient(context);
    const actor = actorOf(context.principal);
    const { id, before } = context.prepared;
    // NOTE: one hold over both writes, so the rename's activity is not inserted before the
    // replacement waits on its locks (docs/api.md, Codex r2 on #580).
    return activitiesLast(tx, async () => {
      let after = before;
      if (args.name !== undefined) {
        after = await renameWorkflow(id, args.name, actor, tx);
      }
      if (args.statuses !== undefined) {
        after = await replaceWorkflowStatuses(
          id,
          args.statuses.map((entry) => ({
            id:
              entry.id === undefined
                ? undefined
                : requireToolId(entry.id, notFound),
            name: entry.name,
            category: entry.category,
            color: entry.color,
            isDefault: entry.isDefault,
            externalId: entry.externalId,
          })),
          actor,
          tx,
          context.changes,
        );
        context.afterCommit.push(() =>
          publishStatusesChange(context.principal.orgId),
        );
      }
      return { before, after };
    });
  },
  // NOTE: both sides are the reader's: `after` read again, `before` (which cannot be) narrowed to
  // the projects the credential asking now sees.
  present: async (recorded, { principal, prepared }) => {
    const viewer = viewerOf(principal);
    const after = await getWorkflow(viewer, prepared.id);
    return {
      before: {
        ...(await workflowSeenBy(viewer, recorded.before as WorkflowDetail)),
        canEdit: after.canEdit,
      },
      after,
    };
  },
});

const PROJECT_SET_WORKFLOW = defineTool({
  name: "project_set_workflow",
  description:
    "Put a project on a workflow: every task of it (the trash included) moves to a status of the new workflow, the one with the same name and category, else the first of the category, else the default (a done task stays done; a cancelled one in a workflow without CANCELED goes to the default, open). Only the project's owner or an admin. With dryRun: true, only the plan, nothing written: call it first and tell the person what moves. Returns { projectId, workflowId, remap: [{ from, to, tasks }], applied }.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    projectId: IdArg("A project you can see."),
    workflowId: IdArg("The workflow (workflows_list)."),
    dryRun: Type.Optional(Type.Boolean()),
  }),
  prepare: async (args, { principal }) => {
    const projectId = await requireProjectToolId(
      principal.orgId,
      args.projectId,
      () => new ProjectForWorkflowNotFoundError(),
    );
    await requireProjectManageable(viewerOf(principal), projectId);
    return { projectId, workflowId: requireToolId(args.workflowId, notFound) };
  },
  handler: async (args, context) =>
    setProjectWorkflow(
      { ...context.prepared, dryRun: args.dryRun === true },
      actorOf(context.principal),
      writeClient(context),
      context.changes,
      context.projectChanges,
    ),
});

const WORKFLOW_DELETE = defineTool({
  name: "workflow_delete",
  description:
    "Delete a workflow no project uses, with its statuses. The default workflow and one a project uses are unprocessable (project_set_workflow moves the project off it first); forbidden unless canEdit. Returns { before, after: null }. Same as DELETE /api/v1/workflows/:id.",
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "This cannot be undone: workflow_create makes a new workflow, with new statuses.",
  },
  input: Type.Object({ workflowId: IdArg("The workflow.") }),
  // NOTE: `before` only when it still answers: a replay comes after the delete and must still
  // return its recorded result, as the REST DELETE, whose prepare only parses the id.
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.workflowId, notFound);
    const before = await getWorkflow(viewerOf(principal), id).catch(
      (error: unknown) => {
        if (error instanceof WorkflowNotFoundError) return null;
        throw error;
      },
    );
    return { id, before };
  },
  handler: async (_args, context) => {
    await deleteWorkflow(
      context.prepared.id,
      actorOf(context.principal),
      writeClient(context),
    );
    context.afterCommit.push(() =>
      publishStatusesChange(context.principal.orgId),
    );
    return { before: context.prepared.before, after: null };
  },
});

export const WORKFLOW_TOOLS = [
  WORKFLOWS_LIST,
  WORKFLOW_CREATE,
  WORKFLOW_UPDATE,
  PROJECT_SET_WORKFLOW,
  WORKFLOW_DELETE,
];
