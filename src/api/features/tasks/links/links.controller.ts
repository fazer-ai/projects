import { Elysia, t } from "elysia";
import { LINK_KIND_INPUTS } from "@/api/features/tasks/links/links.rules";
import { TaskLinkSchema } from "@/api/features/tasks/links/links.schemas";
import {
  createTaskLink,
  deleteTaskLink,
  LinkNotFoundError,
  listTaskLinks,
  reauthorizeCreatedLink,
  reauthorizeLinkDeletion,
} from "@/api/features/tasks/links/links.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import {
  Id,
  IdParam,
  Responded,
  taskPathId,
  taskRef,
  taskWrite,
  taskWriteErrors,
} from "@/api/features/tasks/tasks/tasks.http";
import {
  actorOf,
  authorizeTasks,
} from "@/api/features/tasks/tasks/tasks.service";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { listSchema, SuccessSchema } from "@/api/lib/response-schemas";
import { parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";

const KIND = literalUnion(LINK_KIND_INPUTS);

// NOTE: Links between tasks, stored once in a canonical direction and read from either side.
export const linksController = new Elysia({
  prefix: "/v1",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .get(
    "/tasks/:id/links",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      const id = await taskRef(principal.orgId, params.id);
      const links =
        id === null ? null : await listTaskLinks(viewerOf(principal), id);
      if (!links) {
        set.status = 404;
        return { error: translate("errors.taskNotFound", "Task not found") };
      }
      return { data: links };
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.links.listATaskSLinks.summary",
            "List a task's links",
          ),
          docText(
            "openapi.links.listATaskSLinks.description",
            "Lists links from the perspective of the task in the URL, oldest first. Only links to other tasks the caller can see are included.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.links.theTaskSLinks",
              "Returns the links in `{ data }`. Each link is `{ id, kind, direction, task: { id, title, projectId, doneAt }, createdAt }`. For task `B` in `A BLOCKS B`, `kind` is `BLOCKED_BY` and `direction` is `in`.",
            ),
            listSchema(TaskLinkSchema),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/tasks/:id/links",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        201,
        async () => {
          const id = await taskPathId(principal.orgId, params.id);
          const toTaskId = await taskPathId(principal.orgId, body.toTaskId);
          await authorizeTasks(actor.viewer, [id, toTaskId]);
          return { id, toTaskId };
        },
        async (tx, { id, toTaskId }, changes) => {
          const { created, link } = await createTaskLink(
            id,
            { toTaskId, kind: body.kind },
            actor,
            tx,
            changes,
          );
          return new Responded(created ? 201 : 200, link);
        },
        ({ id }, link) => reauthorizeCreatedLink(actor.viewer, id, link),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object({ toTaskId: Id, kind: KIND }),
      detail: {
        ...doc(
          docText("openapi.links.linkTwoTasks.summary", "Link two tasks"),
          docText(
            "openapi.links.linkTwoTasks.description",
            "Links two tasks and returns the relationship from the perspective of the task in the URL. If the same relationship already exists, either spelling returns the existing link.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.links.theLinkAlreadyExisted",
              "Returns the existing link. Each link is `{ id, kind, direction, task: { id, title, projectId, doneAt }, createdAt }`. For task `B` in `A BLOCKS B`, `kind` is `BLOCKED_BY` and `direction` is `in`.",
            ),
            TaskLinkSchema,
          ),
          201: jsonResponse(
            docText(
              "openapi.links.theNewLink",
              "Returns the new link. Each link is `{ id, kind, direction, task: { id, title, projectId, doneAt }, createdAt }`. For task `B` in `A BLOCKS B`, `kind` is `BLOCKED_BY` and `direction` is `in`.",
            ),
            TaskLinkSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .delete(
    "/tasks/:id/links/:linkId",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = await taskPathId(principal.orgId, params.id);
          const linkId = parseId(params.linkId);
          if (linkId === null) throw new LinkNotFoundError();
          await authorizeTasks(actor.viewer, [id]);
          await reauthorizeLinkDeletion(actor.viewer, id, linkId);
          return { id, linkId };
        },
        async (tx, { id, linkId }, changes) => {
          await deleteTaskLink(id, linkId, actor, tx, changes);
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: t.Object({ id: Id, linkId: Id }),
      detail: {
        ...doc(
          docText("openapi.links.removeALink.summary", "Remove a link"),
          docText(
            "openapi.links.removeALink.description",
            "Removes the link between two tasks. Either of the linked tasks can be used in the request URL.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.links.theLinkIsRemoved", "The link is removed."),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  );
