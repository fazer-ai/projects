import { Elysia, t } from "elysia";
import { MAX_PAGINATION_OFFSET } from "@/api/features/core/principals/principals.service";
import {
  CommentOutcomesSchema,
  CommentSchema,
  CommentThreadPageSchema,
  WrittenCommentSchema,
} from "@/api/features/tasks/comments/comments.schemas";
import {
  authorizeComment,
  authorizeCommentReader,
  authorizeCommentTarget,
  COMMENTS_DEFAULT_LIMIT,
  COMMENTS_MAX_LIMIT,
  CommentNotFoundError,
  type CommentTarget,
  createComment,
  createReply,
  deleteComment,
  getComment,
  listComments,
  listReplies,
  reactToComment,
  toggleCommentChecklistItem,
  updateComment,
  visibleMergedFrom,
} from "@/api/features/tasks/comments/comments.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import {
  CHECKLIST_TOGGLE,
  IdParam,
  mergedCode,
  ruleRefused,
  taskWrite,
  taskWriteErrors,
} from "@/api/features/tasks/tasks/tasks.http";
import {
  actorOf,
  TaskNotFoundError,
} from "@/api/features/tasks/tasks/tasks.service";
import type { Principal } from "@/api/lib/auth";
import { authPlugin } from "@/api/lib/auth";
import { idOfNumber, NO_SUCH_ID } from "@/api/lib/entity-numbers";
import { translate } from "@/api/lib/i18n";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { extend, offsetPageSchema } from "@/api/lib/response-schemas";
import type { TransactionClient } from "@/api/lib/tx";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { REACTION_EMOJI_MAX_LENGTH } from "@/shared/reactions";
import { COMMENT_BODY_MAX_LENGTH } from "@/shared/text-limits";

const NOTIFICATION_WRITE_UNAVAILABLE = t.Object(
  { error: t.String() },
  {
    description: docText(
      "openapi.comments.notificationWriteUnavailable",
      "Service unavailable. Retry if a dependency is down. If the write timed out waiting for notification processing, retry with the same `Idempotency-Key`.",
    ),
  },
);

// NOTE: who may change a comment, shared by its edit, its checkbox and its deletion.
const COMMENT_EDIT_FORBIDDEN = t.Object(
  { error: t.String() },
  {
    description: docText(
      "openapi.comments.editForbidden",
      "Forbidden. A comment is changed by its author, by the person who owns the agent that wrote it, by the agent of the person who wrote it (not a sibling agent of the same owner), or by a credential with the `admin` scope. Write access to the task alone is not enough.",
    ),
  },
);

const COMMENT_TEXT = t.String({
  minLength: 1,
  maxLength: COMMENT_BODY_MAX_LENGTH,
  description: docText(
    "openapi.comments.body",
    "Nonblank Markdown text. An `@handle` for an active user outside a code span or block is recognized as a mention. Handles are matched without regard to case and counted once. Unknown handles remain plain text.",
  ),
});

// NOTE: fazer-ai/projects#1317. The task the writer saw the comment on: a reply or an edit sent once a
// merge or its undo carried the thread elsewhere is refused (409 `comment_moved`) instead of landing
// in front of another audience.
const BODY = t.Object({
  body: COMMENT_TEXT,
  taskId: t.Optional(
    t.String({
      pattern: ID_PATTERN,
      description: docText(
        "openapi.comments.expectedTaskId",
        "The task the caller saw the comment on. When given, the write is refused (409 `comment_moved`, with `taskId`, the task it is on now) if a merge or its undo moved the conversation since.",
      ),
    }),
  ),
});

const COMMENT_MOVED = t.Object(
  {
    error: t.String(),
    code: t.Optional(
      // NOTE: one description for both, since the published spec turns the union into a bare enum.
      t.Union([t.Literal("comment_moved"), t.Literal("merged")], {
        description: docText(
          "openapi.comments.conflictCode",
          "`comment_moved`: a merge or its undo moved the conversation away from the task named in `taskId` since. `merged`: the task was merged into another one, and nothing is written to a merged task.",
        ),
      }),
    ),
    taskId: t.Optional(
      t.Union([t.String(), t.Null()], {
        description: docText(
          "openapi.comments.movedTaskId",
          "The task the conversation is on now, null when it is not on a task.",
        ),
      }),
    ),
  },
  {
    description: docText(
      "openapi.comments.writeConflict",
      "Conflict: the conversation moved to another task since (`comment_moved`), its task was merged into another one (`merged`), or the idempotency key is still running.",
    ),
  },
);

async function expectedTask(
  orgId: bigint,
  raw: string | undefined,
  tx: TransactionClient,
): Promise<bigint | undefined> {
  if (raw === undefined) return undefined;
  return (await idOfNumber("task", orgId, raw, tx)) ?? NO_SUCH_ID;
}

// NOTE: holdout s4 on #488. A new comment on a task or a project is a root: a reply goes to
// `POST /comments/:id/replies`, so a `parentId` sent here is refused (422) instead of dropped.
const NEW_COMMENT_BODY = t.Object({
  body: COMMENT_TEXT,
  parentId: t.Optional(t.Never()),
  replyToCommentId: t.Optional(t.Never()),
});

const REACTION_EMOJI_OPTIONS = {
  minLength: 1,
  maxLength: REACTION_EMOJI_MAX_LENGTH,
};

const REACTION = t.Object({
  emoji: t.String({
    ...REACTION_EMOJI_OPTIONS,
    description: docText(
      "openapi.comments.reactionEmoji",
      "One fully qualified emoji as supplied by an emoji picker, such as `❤️`.",
    ),
  }),
});

const commentPage = (limit: string, offset: string) =>
  t.Object({
    limit: t.Optional(
      t.Numeric({
        minimum: 1,
        maximum: COMMENTS_MAX_LIMIT,
        multipleOf: 1,
        description: limit,
      }),
    ),
    offset: t.Optional(
      t.Numeric({
        minimum: 0,
        maximum: MAX_PAGINATION_OFFSET,
        multipleOf: 1,
        description: offset,
      }),
    ),
  });

const ROOT_PAGE = commentPage(
  docText(
    "openapi.comments.rootPage.limit",
    "Maximum number of top-level comments per page. Defaults to 50 and is capped at 200.",
  ),
  docText(
    "openapi.comments.rootPage.offset",
    "Number of top-level comments to skip.",
  ),
);
const REPLY_PAGE = commentPage(
  docText(
    "openapi.comments.replyPage.limit",
    "Maximum number of replies per page. Defaults to 50 and is capped at 200.",
  ),
  docText("openapi.comments.replyPage.offset", "Number of replies to skip."),
);

// NOTE: the task or project by its number in the caller's organization, its id on the wire (S4b).
async function targetOf(
  orgId: bigint,
  type: CommentTarget["type"],
  raw: string,
): Promise<CommentTarget> {
  const id = await idOfNumber(type === "TASK" ? "task" : "project", orgId, raw);
  if (id === null)
    throw new TaskNotFoundError(type === "TASK" ? "task" : "project");
  return { type, id };
}

function commentPathId(raw: string): bigint {
  const id = parseId(raw);
  if (id === null) throw new CommentNotFoundError();
  return id;
}

async function list(
  principal: Principal,
  type: CommentTarget["type"],
  raw: string,
  query: { limit?: number; offset?: number },
  set: { status?: number | string },
) {
  const id = await idOfNumber(
    type === "TASK" ? "task" : "project",
    principal.orgId,
    raw,
  );
  const page =
    id === null
      ? null
      : await listComments(
          viewerOf(principal),
          { type, id },
          {
            limit: query.limit ?? COMMENTS_DEFAULT_LIMIT,
            offset: query.offset ?? 0,
          },
        );
  if (!page) {
    set.status = 404;
    return {
      error:
        type === "TASK"
          ? translate("errors.taskNotFound", "Task not found")
          : translate("errors.projectNotFound", "Project not found"),
    };
  }
  return page;
}

const LIST_DETAIL = docText(
  "openapi.comments.theRootCommentsOldestFirst",
  "Lists top-level comments from oldest to newest, with a preview of the latest replies to each. Use `GET /comments/:id/replies` to retrieve the remaining replies. Deleted top-level comments appear without content only if they have replies, and deleted replies are omitted.",
);

// NOTE: Comments on tasks and projects, and the two routes of a comment itself. The table is
// polymorphic, so both entities get the same pair of routes and the same rules; a comment is
// visible exactly when its entity is.
export const commentsController = new Elysia({
  prefix: "/v1",
  tags: ["Comments"],
})
  .use(authPlugin)
  .get(
    "/tasks/:id/comments",
    async ({ requirePrincipal, params, query, set }) =>
      list(await requirePrincipal(), "TASK", params.id, query, set),
    {
      requireScope: "read",
      params: IdParam,
      query: ROOT_PAGE,
      detail: {
        ...doc(
          docText(
            "openapi.comments.listATaskSComments.summary",
            "List a task's comments",
          ),
          LIST_DETAIL,
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.comments.aPageOfComments",
              "A page of top-level comments in `{ data, total, limit, offset }`, with pagination counting only top-level comments. Each item has `parentId: null`, up to its three newest `replies` in oldest-first order, and `repliesCount` for all its visible replies. Items with `deleted: true` have an empty body and empty mention and reaction arrays.",
            ),
            CommentThreadPageSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/tasks/:id/comments",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        201,
        async () => {
          const target = await targetOf(principal.orgId, "TASK", params.id);
          await authorizeCommentTarget(actor.viewer, target);
          return target;
        },
        (tx, target, changes) =>
          createComment(target, body.body, actor, tx, {}, changes),
        (_, answer) => visibleMergedFrom(actor.viewer, answer),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: NEW_COMMENT_BODY,
      detail: {
        ...doc(
          docText(
            "openapi.comments.commentOnATask.summary",
            "Comment on a task",
          ),
          docText(
            "openapi.comments.commentOnATask.description",
            "Posts a root comment on the task and subscribes its author and the active users mentioned in it. To reply to a comment, use `POST /comments/:id/replies`.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.comments.theNewComment",
              "The new comment, with recognized mentions in `mentionUserIds` and `mentionedHandles`. `withoutAccess` lists the mentioned people who cannot see where it was posted, each as `{ id, handle, name, kind, as }`. They are not notified.",
            ),
            WrittenCommentSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .get(
    "/projects/:id/comments",
    async ({ requirePrincipal, params, query, set }) =>
      list(await requirePrincipal(), "PROJECT", params.id, query, set),
    {
      requireScope: "read",
      params: IdParam,
      query: ROOT_PAGE,
      detail: {
        ...doc(
          docText(
            "openapi.comments.listAProjectSComments.summary",
            "List a project's comments",
          ),
          LIST_DETAIL,
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.comments.aPageOfComments",
              "A page of top-level comments in `{ data, total, limit, offset }`, with pagination counting only top-level comments. Each item has `parentId: null`, up to its three newest `replies` in oldest-first order, and `repliesCount` for all its visible replies. Items with `deleted: true` have an empty body and empty mention and reaction arrays.",
            ),
            CommentThreadPageSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/projects/:id/comments",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        201,
        async () => {
          const target = await targetOf(principal.orgId, "PROJECT", params.id);
          await authorizeCommentTarget(actor.viewer, target);
          return target;
        },
        (tx, target, changes) =>
          createComment(target, body.body, actor, tx, {}, changes),
        (_, answer) => visibleMergedFrom(actor.viewer, answer),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: NEW_COMMENT_BODY,
      detail: {
        ...doc(
          docText(
            "openapi.comments.commentOnAProject.summary",
            "Comment on a project",
          ),
          docText(
            "openapi.comments.commentOnAProject.description",
            "Posts a comment on the project and subscribes the author to project comments. Mentioning an active user with `@handle` outside code also subscribes that user.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.comments.theNewComment",
              "The new comment, with recognized mentions in `mentionUserIds` and `mentionedHandles`. `withoutAccess` lists the mentioned people who cannot see where it was posted, each as `{ id, handle, name, kind, as }`. They are not notified.",
            ),
            WrittenCommentSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 404, 409, 422, 503), ...ruleRefused() },
    },
  )
  .get(
    "/comments/:id",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      const id = parseId(params.id);
      const comment =
        id === null ? null : await getComment(viewerOf(principal), id);
      if (!comment) {
        set.status = 404;
        return {
          error: translate("errors.commentNotFound", "Comment not found"),
        };
      }
      return comment;
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.comments.getAComment.summary", "Get a comment"),
          docText(
            "openapi.comments.getAComment.description",
            "Reads one comment, with the task or project it is on now (`entityType`, `entityId`). A deleted comment, or one on a task or project the caller cannot see, is 404.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.comments.theComment",
              "The comment, in the shape a thread answers it.",
            ),
            CommentSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/comments/:id/replies",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      const id = parseId(params.id);
      const page =
        id === null
          ? null
          : await listReplies(viewerOf(principal), id, {
              limit: query.limit ?? COMMENTS_DEFAULT_LIMIT,
              offset: query.offset ?? 0,
            });
      if (!page) {
        set.status = 404;
        return {
          error: translate("errors.commentNotFound", "Comment not found"),
        };
      }
      return page;
    },
    {
      requireScope: "read",
      params: IdParam,
      query: REPLY_PAGE,
      detail: {
        ...doc(
          docText(
            "openapi.comments.listACommentSReplies.summary",
            "List a comment's replies",
          ),
          docText(
            "openapi.comments.listACommentSReplies.description",
            "Lists the replies to a root comment from oldest to newest, excluding deleted replies.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.comments.aPageOfReplies",
              "A page of replies in `{ data, total, limit, offset }`.",
            ),
            offsetPageSchema(CommentSchema),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/comments/:id/replies",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        201,
        async () => {
          const id = commentPathId(params.id);
          await authorizeCommentReader(actor.viewer, id);
          return id;
        },
        async (tx, id, changes) =>
          createReply(
            id,
            body.body,
            actor,
            tx,
            changes,
            await expectedTask(principal.orgId, body.taskId, tx),
          ),
        (_, answer) => visibleMergedFrom(actor.viewer, answer),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: BODY,
      detail: {
        ...doc(
          docText(
            "openapi.comments.replyToAComment.summary",
            "Reply to a comment",
          ),
          docText(
            "openapi.comments.replyToAComment.description",
            "Replies to a comment in its root thread, even when replying to another reply. A deleted root can still receive replies while it has at least one reply that has not been deleted.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.comments.theNewReply",
              "The new reply, with the root comment ID in `parentId` and recognized mentions in `mentionUserIds` and `mentionedHandles`. `withoutAccess` lists the mentioned people who cannot see where it was posted, each as `{ id, handle, name, kind, as }`. They are not notified.",
            ),
            WrittenCommentSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 422, 503),
        ...ruleRefused(),
        409: COMMENT_MOVED,
      },
    },
  )
  .patch(
    "/comments/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = commentPathId(params.id);
          await authorizeComment(actor.viewer, id);
          return id;
        },
        async (tx, id, changes) => {
          const { after, notifications, withoutAccess } = await updateComment(
            id,
            body.body,
            actor,
            tx,
            changes,
            await expectedTask(principal.orgId, body.taskId, tx),
          );
          return { ...after, notifications, withoutAccess };
        },
        (_, answer) => visibleMergedFrom(actor.viewer, answer),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: BODY,
      detail: {
        ...doc(
          docText("openapi.comments.editAComment.summary", "Edit a comment"),
          docText(
            "openapi.comments.editAComment.description",
            "Rewrites a comment and updates notifications for mentions removed by the edit. Only newly added mentions subscribe users, and submitting the same body leaves the comment unchanged.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.comments.theEditedCommentWithNotifications",
              "The edited comment, with `editedAt` and `editedBy`. The `notifications` array reports what happened to notifications for removed mentions and is empty when no mentions were removed. Entries contain `handle`, `channel` (`WEB`, `PUSH`, `EMAIL` or null for `not_sent`) and `outcome`. The outcomes are `removed` (unread and removed from the inbox), `kept_read` (already read and kept without the excerpt), `kept_as_comment` (kept as a comment notification), `not_sent` (no notification was sent), `pushed` (already delivered to the device) and `emailed` (already sent by email). `withoutAccess` lists the people the edit newly mentions who cannot see where the comment is, each as `{ id, handle, name, kind, as }`.",
            ),
            extend(WrittenCommentSchema, {
              notifications: CommentOutcomesSchema,
            }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 422),
        ...ruleRefused(),
        403: COMMENT_EDIT_FORBIDDEN,
        409: COMMENT_MOVED,
        503: NOTIFICATION_WRITE_UNAVAILABLE,
      },
    },
  )
  .post(
    "/comments/:id/checkbox",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = commentPathId(params.id);
          await authorizeComment(actor.viewer, id);
          return id;
        },
        async (tx, id, changes) =>
          (await toggleCommentChecklistItem(id, body, actor, tx, changes))
            .after,
        (_, answer) => visibleMergedFrom(actor.viewer, answer),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: CHECKLIST_TOGGLE,
      detail: {
        ...doc(
          docText(
            "openapi.comments.tickABoxOfAComment.summary",
            "Tick a box of a comment",
          ),
          docText(
            "openapi.comments.tickABoxOfAComment.description",
            "Toggles a Markdown checkbox in a comment the caller can edit. The comment changes only if the item is still in the state the caller saw.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.comments.theEditedComment",
              "The edited comment, with its updated `editedAt`.",
            ),
            CommentSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 404, 422, 503),
        ...ruleRefused(),
        403: COMMENT_EDIT_FORBIDDEN,
        409: t.Object(
          {
            error: t.String(),
            code: t.Optional(mergedCode()),
            current: t.Optional(
              t.Unknown({
                description: docText(
                  "openapi.comments.whenTheItemChangedSince",
                  "When the item changed since: the comment as it is now, in the shape this route answers.",
                ),
              }),
            ),
          },
          {
            description: docText(
              "openapi.comments.conflictTheItemIsNo",
              "Conflict: the item is no longer there as the caller saw it (then with `current`), or the idempotency key is still running.",
            ),
          },
        ),
      },
    },
  )
  .post(
    "/comments/:id/reactions",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = commentPathId(params.id);
          await authorizeCommentReader(actor.viewer, id);
          return id;
        },
        async (tx, id, changes) =>
          (await reactToComment(id, body.emoji, true, actor, tx, changes))
            .after,
        (_, answer) => visibleMergedFrom(actor.viewer, answer),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      body: REACTION,
      detail: {
        ...doc(
          docText(
            "openapi.comments.reactToAComment.summary",
            "React to a comment",
          ),
          docText(
            "openapi.comments.reactToAComment.description",
            "Adds an emoji reaction as the caller, including when the caller is an agent. Adding the same reaction again leaves the comment unchanged. Reactions generate no notifications.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.comments.theCommentWithItsReactions",
              "The comment with `reactions`, an array of `{ emoji, count, users }` ordered by the oldest remaining reaction for each emoji.",
            ),
            CommentSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .delete(
    "/comments/:id/reactions",
    async ({
      requirePrincipal,
      params,
      body,
      query,
      set,
      headers,
      request,
    }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, query, set },
        200,
        async () => {
          const id = commentPathId(params.id);
          await authorizeCommentReader(actor.viewer, id);
          return id;
        },
        async (tx, id, changes) =>
          (await reactToComment(id, body.emoji, false, actor, tx, changes))
            .after,
        (_, answer) => visibleMergedFrom(actor.viewer, answer),
      );
    },
    {
      // NOTE: the emoji in the body or in the query: many HTTP clients send no body with a DELETE.
      // Moved into the body before the schema runs, so a request with neither is the schema's 422.
      transform(ctx) {
        const emoji = (ctx.query as { emoji?: unknown }).emoji;
        const current = ctx.body as { emoji?: unknown } | null | undefined;
        if (typeof emoji === "string" && current?.emoji === undefined)
          ctx.body = { ...(current ?? {}), emoji } as typeof ctx.body;
      },
      requireScope: "write",
      params: IdParam,
      body: REACTION,
      query: t.Object({
        emoji: t.Optional(
          t.String({
            ...REACTION_EMOJI_OPTIONS,
            description: docText(
              "openapi.comments.reactionEmojiQuery",
              "Send one fully qualified emoji as `?emoji=` if the client sends no body with `DELETE`.",
            ),
          }),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.comments.removeAReactionFromAComment.summary",
            "Remove a reaction from a comment",
          ),
          docText(
            "openapi.comments.removeAReactionFromAComment.description",
            "Removes the caller's own emoji reaction from a comment. If the reaction is already absent, the comment is unchanged. Removing a reaction generates no notifications.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.comments.theCommentWithItsReactions",
              "The comment with `reactions`, an array of `{ emoji, count, users }` ordered by the oldest remaining reaction for each emoji.",
            ),
            CommentSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .delete(
    "/comments/:id",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        200,
        async () => {
          const id = commentPathId(params.id);
          await authorizeComment(actor.viewer, id);
          return id;
        },
        async (tx, id, changes) => {
          const { notifications } = await deleteComment(id, actor, tx, changes);
          return { success: true as const, notifications };
        },
        (_, answer) => visibleMergedFrom(actor.viewer, answer),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.comments.deleteAComment.summary",
            "Delete a comment",
          ),
          docText(
            "openapi.comments.deleteAComment.description",
            "Deletes a comment from the visible list and updates the notifications it caused. Anyone allowed to edit the comment may delete it.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.comments.theCommentIsDeletedNotifications",
              "Returns `{ success: true, notifications }`. The `notifications` array is empty if the comment caused no notifications. Entries contain `handle`, `channel` (`WEB`, `PUSH`, `EMAIL` or null for `not_sent`) and `outcome`. The outcomes are `removed` (unread and removed from the inbox), `kept_read` (already read and kept without the excerpt), `kept_as_comment` (kept as a comment notification), `not_sent` (no notification was sent), `pushed` (already delivered to the device) and `emailed` (already sent by email).",
            ),
            t.Object({
              success: t.Literal(true),
              notifications: CommentOutcomesSchema,
            }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...taskWriteErrors(401, 403, 404, 422),
        403: COMMENT_EDIT_FORBIDDEN,
        503: NOTIFICATION_WRITE_UNAVAILABLE,
      },
    },
  );
