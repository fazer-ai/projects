import { Elysia, t } from "elysia";
import { ReviewOnApprove } from "@/../generated/prisma/enums";
import { WrittenCommentSchema } from "@/api/features/tasks/comments/comments.schemas";
import { RolledSchema } from "@/api/features/tasks/recurrence/recurrence.schemas";
import { ReviewRuleError } from "@/api/features/tasks/reviews/reviews.rules";
import {
  approveReview,
  cancelReview,
  nudgeReview,
  requestReview,
  requestReviewChanges,
} from "@/api/features/tasks/reviews/reviews.service";
import {
  Id,
  IdParam,
  mergedCode,
  ruleRefused,
  taskPathId,
  taskWrite,
  taskWriteErrors,
} from "@/api/features/tasks/tasks/tasks.http";
import { TaskSchema } from "@/api/features/tasks/tasks/tasks.schemas";
import {
  actorOf,
  authorizeTasks,
  getTask,
  type TaskActor,
  type TaskDetail,
  TaskNotFoundError,
} from "@/api/features/tasks/tasks/tasks.service";
import { authPlugin } from "@/api/lib/auth";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";
import { COMMENT_BODY_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: the schema already held it to the id pattern.
const reviewIdOf = (raw: string): bigint => parseId(raw) as bigint;

async function authorizedTask(actor: TaskActor, raw: string): Promise<bigint> {
  const id = await taskPathId(actor.viewer.orgId, raw);
  await authorizeTasks(actor.viewer, [id]);
  return id;
}

// NOTE: `taskWrite`'s `reauthorize`, as in the tasks controller: the task is rebuilt for the
// credential asking now, so a replay never hands back a project it may no longer see.
async function currentTask(actor: TaskActor, id: bigint): Promise<TaskDetail> {
  const fresh = await getTask(actor.viewer, id);
  if (!fresh) throw new TaskNotFoundError("task");
  return fresh;
}

// NOTE: Review requests on tasks (fazer-ai/projects#259). A task the caller cannot see is a 404 on
// every route, before anything about its request is said.
export const reviewsController = new Elysia({
  prefix: "/v1",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .post(
    "/tasks/:id/review",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        201,
        () => authorizedTask(actor, params.id),
        async (tx, id, changes) => {
          const approverId = parseId(body.approverId);
          if (approverId === null) {
            throw new ReviewRuleError("review_unknown_approver");
          }
          return {
            task: await requestReview(
              id,
              { approverId, note: body.note, onApprove: body.onApprove },
              actor,
              tx,
              changes,
            ),
          };
        },
        async (id) => ({ task: await currentTask(actor, id) }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object(
        {
          approverId: {
            ...Id,
            description: docText(
              "openapi.reviews.approverId",
              "An active person or agent with access to the task. You cannot designate yourself or one of your own agents, but an agent can designate its owner.",
            ),
          },
          note: t.Optional(t.Nullable(t.String({ maxLength: 2000 }))),
          // NOTE: any string, so a value outside the two is the review rules' 422 with `{ error }`,
          // like every other refusal of this route, rather than Elysia's validation report.
          onApprove: t.Optional(
            t.Nullable(
              t.String({
                maxLength: 32,
                description: docText(
                  "openapi.reviews.completeOrReturnWhatApproving",
                  "`complete` or `return`: what approving will do. Omitted or null: `return` when you are (as a person, an agent counting as its owner) one of the task's assignees, `complete` otherwise.",
                ),
              }),
            ),
          ),
        },
        { additionalProperties: false },
      ),
      detail: {
        ...doc(
          docText(
            "openapi.reviews.requestAReviewOfATask.summary",
            "Request a review of a task",
          ),
          docText(
            "openapi.reviews.requestAReviewOfATask.description",
            "Requests a review and notifies the approver. Anyone who can edit the task can request a review. While under review the task stays open: the approver finds it in Today's `awaitingReview`, which counts toward `todayTotal`, and the requester in `waiting`, which does not.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.reviews.theTaskNowUnderReview",
              "Returns `{ task }` with the open request in `task.review`. The task keeps its status and assignees. If an agent requested the review, `review.requestedBy.owner` identifies its owner. `review.approverToldToday` indicates whether the approver has already been notified today, and `review.nudgeAvailableAt` gives the next time a nudge can be sent or is `null` when it is available now.",
            ),
            t.Object({ task: TaskSchema }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .delete(
    "/tasks/:id/review",
    async ({
      requirePrincipal,
      params,
      query,
      body,
      set,
      headers,
      request,
    }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        // NOTE: the query is part of what the call asks, so it is part of what the ledger hashes:
        // the same key with another `reviewId` is another request, not a replay.
        { principal, request, headers, body, query, set },
        200,
        () => authorizedTask(actor, params.id),
        async (tx, id, changes) => ({
          task: await cancelReview(
            id,
            actor,
            tx,
            changes,
            query.reviewId === undefined
              ? undefined
              : reviewIdOf(query.reviewId),
          ),
        }),
        async (id) => ({ task: await currentTask(actor, id) }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      query: t.Object({
        reviewId: t.Optional({
          ...Id,
          description: docText(
            "openapi.reviews.cancelReviewId",
            "Optional ID of the review request to cancel. Supply it to ensure that cancellation applies only to that request. A mismatch returns 409 and leaves the other request open.",
          ),
        }),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.reviews.cancelATaskSReviewRequest.summary",
            "Cancel a task's review request",
          ),
          docText(
            "openapi.reviews.cancelATaskSReviewRequest.description",
            "Cancels an open review request and notifies the approver. The requester or one of their agents can cancel it. With no open request and no request ID supplied, cancellation has no effect.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.reviews.theTaskWithNoReview",
              "Returns `{ task }` with `task.review` set to `null`.",
            ),
            t.Object({ task: TaskSchema }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .post(
    "/tasks/:id/review/approve",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        (tx, id, changes) =>
          approveReview(
            id,
            { reviewId: reviewIdOf(body.reviewId), note: body.note },
            actor,
            tx,
            changes,
          ),
        async (id, result) => ({
          ...result,
          task: await currentTask(actor, id),
        }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object(
        {
          reviewId: {
            ...Id,
            description: docText(
              "openapi.reviews.approveReviewId",
              "Use the `review.id` read from the task. If a different request is now open, the call returns 409 without approving it. Read the task again before answering.",
            ),
          },
          note: t.Optional(t.String({ maxLength: 5000 })),
        },
        { additionalProperties: false },
      ),
      detail: {
        ...doc(
          docText(
            "openapi.reviews.approveATaskUnderReview.summary",
            "Approve a task under review",
          ),
          docText(
            "openapi.reviews.approveATaskUnderReview.description",
            "Approves the review as the designated approver or one of their agents. With `return`, the task stays open on the same occurrence and the requester is notified. With `complete`, approval completes the task and advances a recurring task to its next occurrence when one exists.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.reviews.theApprovedTask",
              "Returns `{ task, rolled, effect }`, with `effect` matching the request's `onApprove`. For `return`, `rolled` is `null` and the assignees stay the same. For `complete`, the response also includes `completionId` when a recurring occurrence is recorded.",
            ),
            t.Object({
              task: TaskSchema,
              rolled: RolledSchema,
              completionId: t.Optional(t.String()),
              effect: literalUnion(Object.values(ReviewOnApprove)),
            }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .post(
    "/tasks/:id/review/request-changes",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        (tx, id, changes) =>
          requestReviewChanges(
            id,
            { reviewId: reviewIdOf(body.reviewId), comment: body.comment },
            actor,
            tx,
            changes,
          ),
        async (id, result) => ({
          ...result,
          task: await currentTask(actor, id),
        }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object(
        {
          reviewId: {
            ...Id,
            description: docText(
              "openapi.reviews.requestChangesReviewId",
              "Use the `review.id` read from the task. If a different request is now open, the call returns 409 without changing it. Read the task again before answering.",
            ),
          },
          comment: t.String({ maxLength: COMMENT_BODY_MAX_LENGTH }),
        },
        { additionalProperties: false },
      ),
      detail: {
        ...doc(
          docText(
            "openapi.reviews.askForChangesOnATask.summary",
            "Ask for changes on a task under review",
          ),
          docText(
            "openapi.reviews.askForChangesOnATask.description",
            "Lets the designated approver or one of their agents request changes by posting a comment on the task. This closes the review request, keeps the task open in its current status, and notifies the requester and assignees.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.reviews.theTaskAndTheComment",
              "Returns `{ task, comment }` with `task.review` set to `null` and the same assignees. `comment.withoutAccess` lists the mentioned people who cannot see the task.",
            ),
            t.Object({ task: TaskSchema, comment: WrittenCommentSchema }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .post(
    "/tasks/:id/review/nudge",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        () => authorizedTask(actor, params.id),
        async (tx, id, changes) => ({
          task: await nudgeReview(
            id,
            { reviewId: reviewIdOf(body.reviewId) },
            actor,
            tx,
            changes,
          ),
        }),
        async (id) => ({ task: await currentTask(actor, id) }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: t.Object(
        {
          reviewId: {
            ...Id,
            description: docText(
              "openapi.reviews.nudgeReviewId",
              "Send the `review.id` read from the task. If the open request has changed, read the task again before retrying.",
            ),
          },
        },
        { additionalProperties: false },
      ),
      detail: {
        ...doc(
          docText(
            "openapi.reviews.tellTheApproverAgainAboutA.summary",
            "Tell the approver again about a review request",
          ),
          docText(
            "openapi.reviews.tellTheApproverAgainAboutA.description",
            "Lets the requester or one of their agents notify the approver again about an open review request. Sending a nudge restarts the reminder schedule.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.reviews.theTaskStillUnderReview",
              "Returns `{ task }` with the open review request and `review.approverToldToday` set to `true`. `review.nudgeAvailableAt` gives the start of the approver’s next day.",
            ),
            t.Object({ task: TaskSchema }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 422, 503),
        ...ruleRefused(),
        409: t.Object(
          {
            error: t.String(),
            code: t.Optional(mergedCode()),
            nudgeAvailableAt: t.Optional(
              t.String({
                format: "date-time",
                description: docText(
                  "openapi.reviews.onARefusalForThe",
                  "On a refusal for the day: when a nudge can go again, the start of the approver's next day on their calendar.",
                ),
              }),
            ),
          },
          {
            description: docText(
              "openapi.reviews.conflictNoOpenRequestOr",
              "Conflict. The task has no open review request, the open request differs from `reviewId`, or the approver was already notified today. In the last case, `nudgeAvailableAt` gives the next time a nudge can be sent.",
            ),
          },
        ),
      },
    },
  );
