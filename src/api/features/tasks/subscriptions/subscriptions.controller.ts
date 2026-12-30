import { Elysia, t } from "elysia";
import {
  PEOPLE_QUERY,
  serializePeoplePage,
} from "@/api/features/core/principals/principals.http";
import { PeoplePageSchema } from "@/api/features/core/principals/principals.schemas";
import { searchPeople } from "@/api/features/core/principals/principals.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import {
  followerCandidatesWhere,
  projectFollowerCandidatesWhere,
} from "@/api/features/tasks/reviews/approvers.service";
import { SubscriberSchema } from "@/api/features/tasks/subscriptions/subscriptions.schemas";
import {
  authorizeProjectSubscription,
  listProjectSubscribers,
  listTaskSubscribers,
  subscribeToProject,
  subscribeToTask,
  unsubscribeFromProject,
  unsubscribeFromTask,
} from "@/api/features/tasks/subscriptions/subscriptions.service";
import {
  Id,
  IdParam,
  projectRef,
  ruleRefused,
  taskPathId,
  taskRef,
  taskWrite,
  taskWriteErrors,
} from "@/api/features/tasks/tasks/tasks.http";
import {
  actorOf,
  authorizeTasks,
  type TaskActor,
  TaskNotFoundError,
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

async function authorizedTask(actor: TaskActor, raw: string): Promise<bigint> {
  const id = await taskPathId(actor.viewer.orgId, raw);
  await authorizeTasks(actor.viewer, [id]);
  return id;
}

const FOLLOWER_PARAMS = t.Object({ id: Id, userId: Id });

async function authorizedFollower(
  actor: TaskActor,
  params: { id: string; userId: string },
): Promise<{ id: bigint; userId: bigint }> {
  const id = await authorizedTask(actor, params.id);
  const userId = parseId(params.userId);
  if (userId === null) throw new TaskNotFoundError("person");
  return { id, userId };
}

// NOTE: Who follows a task, and the caller's own subscription. The automatic ones are written by
// the task and comment services: the creator (AUTHOR), each person assigned (ASSIGNEE), each
// comment author (COMMENTER) and each person mentioned in the description or a comment
// (MENTIONED).
export const subscriptionsController = new Elysia({
  prefix: "/v1",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .get(
    "/tasks/:id/subscribers",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      const id = await taskRef(principal.orgId, params.id);
      const subscribers =
        id === null ? null : await listTaskSubscribers(viewerOf(principal), id);
      if (!subscribers) {
        set.status = 404;
        return { error: translate("errors.taskNotFound", "Task not found") };
      }
      return { data: subscribers };
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.listATaskSSubscribers.summary",
            "List a task's subscribers",
          ),
          docText(
            "openapi.subscriptions.listATaskSSubscribers.description",
            "Lists active subscribers to the task, oldest subscription first. These subscribers are notified when a new comment is posted.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.subscriptions.theTaskSSubscribers",
              "Returns subscribers in `data`. Each subscription has `{ user: { id, handle, name, kind, avatarUrl, owner }, reason, reasons, createdAt }`. The `reasons` array lists the reasons in the order they were acquired (`AUTHOR`, `ASSIGNEE`, `COMMENTER`, `MENTIONED` or `MANUAL`), and `reason` is the most recent one.",
            ),
            listSchema(SubscriberSchema),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .put(
    "/tasks/:id/subscription",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        (tx, id, changes) =>
          subscribeToTask(id, actor, tx, actor.viewer.userId, changes),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.subscribeToATask.summary",
            "Subscribe to a task",
          ),
          docText(
            "openapi.subscriptions.subscribeToATask.description",
            "Adds `MANUAL` as a reason for the caller to follow the task, preserving any existing reasons. Repeating the request has no additional effect.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.subscriptions.subscribeToATask.response",
              "Returns the caller’s subscription. Each subscription has `{ user: { id, handle, name, kind, avatarUrl, owner }, reason, reasons, createdAt }`. The `reasons` array lists the reasons in the order they were acquired (`AUTHOR`, `ASSIGNEE`, `COMMENTER`, `MENTIONED` or `MANUAL`), and `reason` is the most recent one.",
            ),
            SubscriberSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .delete(
    "/tasks/:id/subscription",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        async (tx, id, changes) => {
          await unsubscribeFromTask(
            id,
            actor,
            tx,
            actor.viewer.userId,
            changes,
          );
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.unsubscribeFromATask.summary",
            "Unsubscribe from a task",
          ),
          docText(
            "openapi.subscriptions.unsubscribeFromATask.description",
            "Unsubscribes the caller from the task regardless of why they were subscribed. A later assignment, mention or comment can subscribe them again.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.subscriptions.theCallerIsNoLonger",
              "The caller is no longer subscribed.",
            ),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  // NOTE: fazer-ai/projects#736. The same two writes for someone else, by whoever sees the task: a
  // subscription decides only what a person is notified about, and any new reason to follow undoes a
  // removal.
  .get(
    "/tasks/:id/subscribers/candidates",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      const id = await taskRef(principal.orgId, params.id);
      const among =
        id === null
          ? null
          : await followerCandidatesWhere(viewerOf(principal), id);
      if (!among) {
        set.status = 404;
        return { error: translate("errors.taskNotFound", "Task not found") };
      }
      return serializePeoplePage(
        await searchPeople({
          orgId: principal.orgId,
          q: query.q,
          kind: query.kind,
          limit: query.limit,
          offset: query.offset,
          among,
        }),
      );
    },
    {
      requireScope: "read",
      params: IdParam,
      query: PEOPLE_QUERY,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.whoCanFollowATask.summary",
            "Who can follow a task",
          ),
          docText(
            "openapi.subscriptions.whoCanFollowATask.description",
            "Lists the active people and agents who can see the task, with the search and pagination of `GET /people`. An agent sees what its owner sees.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.subscriptions.aPageOfPeople", "A page of people."),
            PeoplePageSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .put(
    "/tasks/:id/subscribers/:userId",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedFollower(actor, params),
        (tx, { id, userId }, changes) =>
          subscribeToTask(id, actor, tx, userId, changes),
      );
    },
    {
      requireScope: "write",
      params: FOLLOWER_PARAMS,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.addASubscriber.summary",
            "Add a subscriber to a task",
          ),
          docText(
            "openapi.subscriptions.addASubscriber.description",
            "Makes a person or an agent follow the task, with the reason `MANUAL` kept next to any other. Answers 404 for someone who cannot see the task. Repeating the request has no additional effect.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.subscriptions.addASubscriber.response",
              "The person's subscription, in the shape of `GET /tasks/{id}/subscribers`.",
            ),
            SubscriberSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .delete(
    "/tasks/:id/subscribers/:userId",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedFollower(actor, params),
        async (tx, { id, userId }, changes) => {
          await unsubscribeFromTask(id, actor, tx, userId, changes);
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: FOLLOWER_PARAMS,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.removeASubscriber.summary",
            "Remove a subscriber from a task",
          ),
          docText(
            "openapi.subscriptions.removeASubscriber.description",
            "Removes a person from the task's subscribers, whatever their reasons. A later assignment, mention or comment can subscribe them again. Someone who does not follow the task answers the same success.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.subscriptions.thePersonIsNoLonger",
              "The person is no longer subscribed.",
            ),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  );

async function authorizedProject(
  actor: TaskActor,
  raw: string,
): Promise<bigint> {
  const id = await projectRef(actor.viewer.orgId, raw);
  if (id === null) throw new TaskNotFoundError("project");
  await authorizeProjectSubscription(actor.viewer, id);
  return id;
}

async function authorizedProjectFollower(
  actor: TaskActor,
  params: { id: string; userId: string },
): Promise<{ id: bigint; userId: bigint }> {
  const id = await authorizedProject(actor, params.id);
  const userId = parseId(params.userId);
  if (userId === null) throw new TaskNotFoundError("project_person");
  return { id, userId };
}

// NOTE: fazer-ai/projects#26. Who follows a project's comment thread, and the caller's own
// subscription to it. The automatic ones are written by a comment on the project: its author
// (COMMENTER) and each person it mentions (MENTIONED).
export const projectSubscriptionsController = new Elysia({
  prefix: "/v1",
  tags: ["Projects"],
})
  .use(authPlugin)
  .get(
    "/projects/:id/subscribers",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      const id = await projectRef(principal.orgId, params.id);
      const subscribers =
        id === null
          ? null
          : await listProjectSubscribers(viewerOf(principal), id);
      if (!subscribers) {
        set.status = 404;
        return {
          error: translate("errors.projectNotFound", "Project not found"),
        };
      }
      return { data: subscribers };
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.listAProjectSSubscribers.summary",
            "List a project's subscribers",
          ),
          docText(
            "openapi.subscriptions.listAProjectSSubscribers.description",
            "Lists the active users who receive notifications about new project comments, ordered from the oldest subscription to the newest.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.subscriptions.theProjectSSubscribers",
              "Returns subscribers in `data`. Each subscription has `{ user: { id, handle, name, kind, avatarUrl, owner }, reason, reasons, createdAt }`. The `reasons` array lists the reasons in the order they were acquired (`COMMENTER`, `MENTIONED` or `MANUAL`), and `reason` is the most recent one.",
            ),
            listSchema(SubscriberSchema),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .put(
    "/projects/:id/subscription",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedProject(actor, params.id),
        (tx, id, changes) =>
          subscribeToProject(id, actor, tx, actor.viewer.userId, changes),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.subscribeToAProject.summary",
            "Subscribe to a project",
          ),
          docText(
            "openapi.subscriptions.subscribeToAProject.description",
            "Subscribes the caller to project comments by adding the `MANUAL` reason alongside any existing reasons. Repeating the request is idempotent.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.subscriptions.subscribeToAProject.response",
              "Returns the caller’s subscription. Each subscription has `{ user: { id, handle, name, kind, avatarUrl, owner }, reason, reasons, createdAt }`. The `reasons` array lists the reasons in the order they were acquired (`COMMENTER`, `MENTIONED` or `MANUAL`), and `reason` is the most recent one.",
            ),
            SubscriberSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 409, 422, 503), ...ruleRefused() },
    },
  )
  .delete(
    "/projects/:id/subscription",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedProject(actor, params.id),
        async (tx, id, changes) => {
          await unsubscribeFromProject(
            id,
            actor,
            tx,
            actor.viewer.userId,
            changes,
          );
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.unsubscribeFromAProject.summary",
            "Unsubscribe from a project",
          ),
          docText(
            "openapi.subscriptions.unsubscribeFromAProject.description",
            "Unsubscribes the caller from project comments regardless of the subscription reason. A later comment or mention subscribes the caller again.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.subscriptions.theCallerIsNoLonger",
              "The caller is no longer subscribed.",
            ),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 409, 422, 503), ...ruleRefused() },
    },
  )
  // NOTE: fazer-ai/projects#1564. For someone else, as on a task.
  .get(
    "/projects/:id/subscribers/candidates",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      const id = await projectRef(principal.orgId, params.id);
      const among =
        id === null
          ? null
          : await projectFollowerCandidatesWhere(viewerOf(principal), id);
      if (!among) {
        set.status = 404;
        return {
          error: translate("errors.projectNotFound", "Project not found"),
        };
      }
      return serializePeoplePage(
        await searchPeople({
          orgId: principal.orgId,
          q: query.q,
          kind: query.kind,
          limit: query.limit,
          offset: query.offset,
          among,
        }),
      );
    },
    {
      requireScope: "read",
      params: IdParam,
      query: PEOPLE_QUERY,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.whoCanFollowAProject.summary",
            "Who can follow a project",
          ),
          docText(
            "openapi.subscriptions.whoCanFollowAProject.description",
            "Lists the active people and agents who can see the project, with the search and pagination of `GET /people`. An agent sees what its owner sees.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.subscriptions.aPageOfPeople", "A page of people."),
            PeoplePageSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .put(
    "/projects/:id/subscribers/:userId",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedProjectFollower(actor, params),
        (tx, { id, userId }, changes) =>
          subscribeToProject(id, actor, tx, userId, changes),
      );
    },
    {
      requireScope: "write",
      params: FOLLOWER_PARAMS,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.addAProjectSubscriber.summary",
            "Add a subscriber to a project",
          ),
          docText(
            "openapi.subscriptions.addAProjectSubscriber.description",
            "Makes a person or an agent follow the comments of the project, with the reason `MANUAL` kept next to any other. Answers 404 for someone who cannot see the project. Repeating the request has no additional effect.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.subscriptions.addAProjectSubscriber.response",
              "The person's subscription, in the shape of `GET /projects/{id}/subscribers`.",
            ),
            SubscriberSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .delete(
    "/projects/:id/subscribers/:userId",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedProjectFollower(actor, params),
        async (tx, { id, userId }, changes) => {
          await unsubscribeFromProject(id, actor, tx, userId, changes);
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: FOLLOWER_PARAMS,
      detail: {
        ...doc(
          docText(
            "openapi.subscriptions.removeAProjectSubscriber.summary",
            "Remove a subscriber from a project",
          ),
          docText(
            "openapi.subscriptions.removeAProjectSubscriber.description",
            "Removes a person from the project's subscribers, whatever their reasons. A later mention or comment can subscribe them again. Someone who does not follow the comments of the project answers the same success.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.subscriptions.thePersonIsNoLonger",
              "The person is no longer subscribed.",
            ),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  );
