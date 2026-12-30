import { Elysia, t } from "elysia";
import { publishStatusesChange } from "@/api/features/realtime/realtime.service";
import { COLOR_PATTERN } from "@/api/features/tasks/projects/projects.rules";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import {
  defaultWorkflowId,
  listAllStatuses,
  listStatuses,
  projectWorkflowId,
  replaceStatuses,
  type StatusInput,
  StatusRuleError,
} from "@/api/features/tasks/statuses/statuses.service";
import {
  Id,
  ruleRefused,
  taskWrite,
} from "@/api/features/tasks/tasks/tasks.http";
import { actorOf } from "@/api/features/tasks/tasks/tasks.service";
import { StatusSchema } from "@/api/features/tasks/workflows/workflows.schemas";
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
import { STATUS_NAME_MAX_LENGTH } from "@/shared/text-limits";

function notFound() {
  return translate("errors.projectNotFound", "Project not found");
}

const StatusEntry = t.Object({
  id: t.Optional(Id),
  name: t.String({ minLength: 1, maxLength: STATUS_NAME_MAX_LENGTH }),
  category: t.Union([
    t.Literal("BACKLOG"),
    t.Literal("TODO"),
    t.Literal("IN_PROGRESS"),
    t.Literal("DONE"),
    t.Literal("CANCELED"),
  ]),
  color: t.Optional(t.Nullable(t.String({ pattern: COLOR_PATTERN }))),
  sortOrder: t.Optional(
    t.Integer({
      minimum: -2_147_483_648,
      maximum: 2_147_483_647,
      description: docText(
        "openapi.statuses.replaceTheTaskStatuses.sortOrder",
        "Uses this order when every entry provides `sortOrder`. Otherwise the order of the entries is used.",
      ),
    }),
  ),
  isDefault: t.Optional(t.Boolean()),
  externalId: t.Optional(t.Nullable(t.String({ maxLength: 200 }))),
});

export const StatusList = t.Array(StatusEntry, { minItems: 1, maxItems: 100 });

export type StatusBody =
  | (typeof StatusList)["static"]
  | { statuses: (typeof StatusList)["static"] }
  | { data: (typeof StatusList)["static"] };

// NOTE: past the bigint range it is a status of no workflow, as any other id nothing has.
function statusRef(raw: string): bigint {
  const id = parseId(raw);
  if (id === null) throw new StatusRuleError("unknown_status");
  return id;
}

// NOTE: The list travels bare or wrapped: `{ data }` is what GET answers, so a client can send back
// what it read, and `{ statuses }` is the natural spelling of the rest.
export function statusEntriesOf(body: StatusBody): StatusInput[] {
  const list = Array.isArray(body)
    ? body
    : "statuses" in body
      ? body.statuses
      : body.data;
  return list.map((entry) => ({
    id: entry.id === undefined ? undefined : statusRef(entry.id),
    name: entry.name,
    category: entry.category,
    color: entry.color,
    sortOrder: entry.sortOrder,
    isDefault: entry.isDefault,
    externalId: entry.externalId,
  }));
}

// NOTE: The statuses of a workflow, in order. Without `projectId` the default workflow's, which is
// also the list `PUT` replaces (admin); with it, the workflow of that project, a 404 when the caller
// cannot see the project.
export const statusesController = new Elysia({
  prefix: "/v1/statuses",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .get(
    "/",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      const standard = await defaultWorkflowId(principal.orgId);
      const defaultWorkflow = standard.toString();
      if (query.all === true) {
        return {
          data: await listAllStatuses(principal.orgId),
          defaultWorkflowId: defaultWorkflow,
        };
      }
      if (query.projectId === undefined) {
        return {
          data: await listStatuses(standard),
          defaultWorkflowId: defaultWorkflow,
        };
      }
      const projectId = await idOfNumber(
        "project",
        principal.orgId,
        query.projectId,
      );
      const workflowId =
        projectId === null
          ? null
          : await projectWorkflowId(viewerOf(principal), projectId);
      if (workflowId === null) {
        set.status = 404;
        return { error: notFound() };
      }
      return {
        data: await listStatuses(workflowId),
        defaultWorkflowId: defaultWorkflow,
      };
    },
    {
      requireScope: "read",
      query: t.Object({
        projectId: t.Optional(Id),
        all: t.Optional(
          t.BooleanString({
            description: docText(
              "openapi.statuses.listTaskStatuses.all",
              "Use `all=true` to list statuses from every workflow, starting with the default workflow.",
            ),
          }),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.statuses.listTaskStatuses.summary",
            "List task statuses",
          ),
          docText(
            "openapi.statuses.listTaskStatuses.description",
            "Lists task statuses in workflow order. A task can use statuses with the same `workflowId` as its current status.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.statuses.theStatusesInOrder",
              "Returns `{ data, defaultWorkflowId }`. Each status has `id`, `workflowId`, `name`, `category`, `color`, `sortOrder`, `isDefault`, and `externalId`. The category is one of BACKLOG, TODO, IN_PROGRESS, DONE, or CANCELED.",
            ),
            t.Object({
              data: t.Array(StatusSchema),
              defaultWorkflowId: t.String(),
            }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .put(
    "/",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const answer = await taskWrite(
        { principal, request, headers, body, set },
        200,
        () => statusEntriesOf(body as StatusBody),
        async (tx, entries, changes) => ({
          data: await replaceStatuses(
            await defaultWorkflowId(principal.orgId, tx),
            entries,
            actorOf(principal),
            tx,
            changes,
          ),
        }),
      );
      // NOTE: the rule `taskWrite` publishes its own changes by: a success that is not a replay is a
      // run that committed. A run alone proves nothing: one whose reservation a retry took over rolls
      // back and answers with that retry's replay (Codex r4 on #312).
      if (
        Number(set.status ?? 200) < 300 &&
        set.headers["idempotent-replayed"] !== "true"
      ) {
        publishStatusesChange(principal.orgId);
      }
      return answer;
    },
    {
      requireScope: "admin",
      body: t.Union([
        StatusList,
        t.Object({ statuses: StatusList }),
        t.Object({ data: StatusList }),
      ]),
      detail: {
        ...doc(
          docText(
            "openapi.statuses.replaceTheTaskStatuses.summary",
            "Replace the task statuses",
          ),
          docText(
            "openapi.statuses.replaceTheTaskStatuses.description",
            "Replaces the default workflow’s entire status list. Send the list directly or wrap it in `{ statuses }` or `{ data }`. Entries with `id` update existing statuses, entries without `id` create statuses, and omitted statuses are deleted.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.statuses.theStatusesInTheirNew",
              "The statuses, in their new order.",
            ),
            listSchema(StatusSchema),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 409, 503),
        ...ruleRefused(
          docText(
            "openapi.statuses.replaceTheTaskStatuses.response422",
            "Unprocessable request. Supply exactly one default status outside DONE and CANCELED, at least one DONE status, and only existing `id` values, each at most once. A status used by tasks cannot be removed or moved into or out of DONE. The list stays unchanged.",
          ),
        ),
      },
    },
  );
