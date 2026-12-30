import { Elysia, t } from "elysia";
import { publishStatusesChange } from "@/api/features/realtime/realtime.service";
import {
  type ProjectChange,
  publishChange,
  viewerOf,
} from "@/api/features/tasks/projects/projects.service";
import {
  type StatusBody,
  StatusList,
  statusEntriesOf,
} from "@/api/features/tasks/statuses/statuses.controller";
import {
  Id,
  IdParam,
  ruleRefused,
  taskWrite,
} from "@/api/features/tasks/tasks/tasks.http";
import { actorOf } from "@/api/features/tasks/tasks/tasks.service";
import {
  WorkflowChangeSchema,
  WorkflowSchema,
} from "@/api/features/tasks/workflows/workflows.schemas";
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
  WorkflowNotFoundError,
} from "@/api/features/tasks/workflows/workflows.service";
import { authPlugin } from "@/api/lib/auth";
import { idOfNumber } from "@/api/lib/entity-numbers";
import { translate } from "@/api/lib/i18n";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { listSchema } from "@/api/lib/response-schemas";
import { parseId } from "@/shared/ids";
import { WORKFLOW_NAME_MAX_LENGTH } from "@/shared/text-limits";

function workflowId(raw: string): bigint {
  const id = parseId(raw);
  if (id === null) throw new WorkflowNotFoundError();
  return id;
}

// NOTE: a write that committed and is not a replay is what gets published, the rule `taskWrite`
// follows for its own changes.
function committed(set: {
  status?: number | string;
  headers: Record<string, unknown>;
}): boolean {
  return (
    Number(set.status ?? 200) < 300 &&
    set.headers["idempotent-replayed"] !== "true"
  );
}

const NAME = t.String({ minLength: 1, maxLength: WORKFLOW_NAME_MAX_LENGTH });

const WORKFLOW_NOTE = docText(
  "openapi.workflows.aWorkflowIsAnOrdered",
  "Returns a workflow, its ordered statuses and the projects using it that the caller can see.",
);

// NOTE: Workflows. Everybody reads them; whoever writes creates one; changing one is for whoever it
// cannot surprise (`canEdit`). Putting a project on a workflow is a write of the project, in the
// projects' path below.
export const workflowsController = new Elysia({
  prefix: "/v1",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .get(
    "/workflows",
    async ({ requirePrincipal }) => {
      const principal = await requirePrincipal();
      return { data: await listWorkflows(viewerOf(principal)) };
    },
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText("openapi.workflows.listWorkflows.summary", "List workflows"),
          docText(
            "openapi.workflows.listWorkflows.description",
            "Lists all workflows, with the default workflow first. Each workflow shows only the projects the caller can see.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.workflows.theWorkflows",
              "Each workflow includes `id`, `name`, `isDefault`, `statuses`, `projectCount`, `projects` and `canEdit`. `canEdit` indicates permission to rename the workflow, change its statuses or delete it. Admins may edit the default workflow, while other workflows can also be edited by owners of all projects using them, or by any caller with write access if no project uses them.",
            ),
            listSchema(WorkflowSchema),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .get(
    "/workflows/:id",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      try {
        return await getWorkflow(viewerOf(principal), workflowId(params.id));
      } catch (error) {
        if (!(error instanceof WorkflowNotFoundError)) throw error;
        set.status = 404;
        return {
          error: translate("errors.workflowNotFound", "Workflow not found"),
        };
      }
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.workflows.getAWorkflow.summary", "Get a workflow"),
          WORKFLOW_NOTE,
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.workflows.theWorkflowDetails",
              "The workflow includes `id`, `name`, `isDefault`, `statuses`, `projectCount`, `projects` and `canEdit`. `canEdit` indicates permission to rename the workflow, change its statuses or delete it. Admins may edit the default workflow, while other workflows can also be edited by owners of all projects using them, or by any caller with write access if no project uses them.",
            ),
            WorkflowSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/workflows",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      return taskWrite(
        { principal, request, headers, body, set },
        201,
        () => ({
          name: body.name,
          copyFromId:
            body.copyFromId === undefined
              ? undefined
              : workflowId(body.copyFromId),
        }),
        (tx, input) => createWorkflow(input, actorOf(principal), tx),
        // NOTE: a workflow's `projects` and `canEdit` are the reader's, so a replay answers them
        // for the credential asking now, never the recorded ones (docs/projects.md).
        (_input, created) =>
          getWorkflow(viewerOf(principal), BigInt(created.id)),
      );
    },
    {
      requireScope: "write",
      body: t.Object({
        name: NAME,
        copyFromId: t.Optional({
          ...Id,
          description: docText(
            "openapi.workflows.createCopyFromId",
            "ID of the workflow whose statuses to copy. If omitted, copies the default workflow’s statuses.",
          ),
        }),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.workflows.createAWorkflow.summary",
            "Create a workflow",
          ),
          docText(
            "openapi.workflows.createAWorkflow.description",
            "Creates a workflow by copying the statuses of an existing workflow. The new workflow starts with no projects. Assign a project to it with `PUT /projects/:id/workflow`.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText("openapi.workflows.theWorkflow", "The workflow."),
            WorkflowSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 409, 422, 503), ...ruleRefused() },
    },
  )
  .patch(
    "/workflows/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => workflowId(params.id),
        (tx, id) => renameWorkflow(id, body.name, actorOf(principal), tx),
        (id) => getWorkflow(viewerOf(principal), id),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({ name: NAME }),
      detail: {
        ...doc(
          docText(
            "openapi.workflows.renameAWorkflow.summary",
            "Rename a workflow",
          ),
          docText(
            "openapi.workflows.renameAWorkflow.description",
            "Renames a workflow the caller has permission to edit.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.workflows.theWorkflow", "The workflow."),
            WorkflowSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 409, 422, 503), ...ruleRefused() },
    },
  )
  .put(
    "/workflows/:id/statuses",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      let published = false;
      const publish = () => {
        if (published || !committed(set)) return;
        published = true;
        publishStatusesChange(principal.orgId);
      };
      const answer = await taskWrite(
        { principal, request, headers, body, set },
        200,
        () => ({
          id: workflowId(params.id),
          entries: statusEntriesOf(body as StatusBody),
        }),
        (tx, input, changes) =>
          replaceWorkflowStatuses(
            input.id,
            input.entries,
            actorOf(principal),
            tx,
            changes,
          ),
        // NOTE: the change is published BEFORE the re-read, as `taskWrite` does for tasks: the
        // replacement already committed, and a re-read that fails must not cost every other
        // client the invalidation, which no replay would send (Codex r3 on #580).
        (input) => {
          publish();
          return getWorkflow(viewerOf(principal), input.id);
        },
      );
      publish();
      return answer;
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Union([
        StatusList,
        t.Object({ statuses: StatusList }),
        t.Object({ data: StatusList }),
      ]),
      detail: {
        ...doc(
          docText(
            "openapi.workflows.replaceAWorkflowSStatuses.summary",
            "Replace a workflow's statuses",
          ),
          docText(
            "openapi.workflows.replaceAWorkflowSStatuses.description",
            "Replaces the entire list of statuses for a workflow under the same rules as `PUT /statuses`. Keep statuses already in use and preserve whether each of them belongs to DONE.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.workflows.theWorkflow", "The workflow."),
            WorkflowSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 409, 422, 503), ...ruleRefused() },
    },
  )
  .delete(
    "/workflows/:id",
    async ({ requirePrincipal, params, set, headers, request }) => {
      const principal = await requirePrincipal();
      const answer = await taskWrite(
        { principal, request, headers, body: undefined, set },
        200,
        () => workflowId(params.id),
        async (tx, id) => {
          await deleteWorkflow(id, actorOf(principal), tx);
          return { deleted: id.toString() };
        },
      );
      if (committed(set)) publishStatusesChange(principal.orgId);
      return answer;
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.workflows.deleteAWorkflow.summary",
            "Delete a workflow",
          ),
          docText(
            "openapi.workflows.deleteAWorkflow.description",
            "Deletes a workflow that no project uses. The default workflow cannot be deleted.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.workflows.deleted", "Returns `{ deleted }`."),
            t.Object({ deleted: t.String() }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 409, 422, 503), ...ruleRefused() },
    },
  )
  .put(
    "/projects/:id/workflow",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const announced: ProjectChange[] = [];
      const answer = await taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const projectId = await idOfNumber(
            "project",
            principal.orgId,
            params.id,
          );
          if (projectId === null) throw new ProjectForWorkflowNotFoundError();
          await requireProjectManageable(viewerOf(principal), projectId);
          return {
            projectId,
            workflowId: workflowId(body.workflowId),
            dryRun: body.dryRun === true,
          };
        },
        (tx, input, changes) => {
          announced.length = 0;
          return setProjectWorkflow(
            input,
            actorOf(principal),
            tx,
            changes,
            announced,
          );
        },
      );
      if (committed(set)) {
        for (const change of announced) publishChange(change);
      }
      return answer;
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({
        workflowId: Id,
        dryRun: t.Optional(
          t.Boolean({
            description: docText(
              "openapi.workflows.setProjectWorkflowDryRun",
              "Set to `true` to preview the status mapping without changing the project or its tasks.",
            ),
          }),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.workflows.putAProjectOnAWorkflow.summary",
            "Put a project on a workflow",
          ),
          docText(
            "openapi.workflows.putAProjectOnAWorkflow.description",
            "Changes the project's workflow and maps all task statuses, including those of trashed tasks. It matches by name and category first, then uses the first status in the same category, then the default status. Only the project owner or an admin can do this.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.workflows.thePlanAppliedOrNot",
              "Returns `{ projectId, workflowId, remap: [{ from, to, tasks }], applied }`. Each `remap` entry gives the source and destination statuses and the number of affected tasks. With `dryRun: true`, `applied` is false.",
            ),
            WorkflowChangeSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 409, 422, 503), ...ruleRefused() },
    },
  );
