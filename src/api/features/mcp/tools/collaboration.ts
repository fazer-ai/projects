import { Type } from "@sinclair/typebox";
import { memberWhere } from "@/api/features/core/principals/active-user";
import { MAX_PAGINATION_OFFSET } from "@/api/features/core/principals/principals.service";
import {
  IdArg,
  idOfHandle,
  requireProjectToolId,
  requireTaskToolId,
  requireToolId,
} from "@/api/features/mcp/tools/args";
import {
  WITHOUT_ACCESS_NOTE,
  withoutAvatars,
} from "@/api/features/mcp/tools/compact-task";
import {
  defineTool,
  type McpToolContext,
  McpToolError,
  writeClient,
} from "@/api/features/mcp/tools/define";
import {
  CHECKLIST_TOOL_NOTE,
  ChecklistArgs,
  TaskIdArg,
} from "@/api/features/mcp/tools/tasks";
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
  listComments,
  listReplies,
  REPLIES_SHOWN,
  reactToComment,
  toggleCommentChecklistItem,
  updateComment,
  visibleMergedFrom,
} from "@/api/features/tasks/comments/comments.service";
import { LINK_KIND_INPUTS } from "@/api/features/tasks/links/links.rules";
import {
  createTaskLink,
  deleteTaskLink,
  LinkNotFoundError,
  listTaskLinks,
  reauthorizeLinkDeletion,
} from "@/api/features/tasks/links/links.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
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
  readSubscriber,
  type SubscribedEntity,
} from "@/api/features/tasks/subscriptions/subscriptions.store";
import { REFUSAL_CODES } from "@/api/features/tasks/tasks/refusal-codes";
import { mergedBetween } from "@/api/features/tasks/tasks/tasks.merge";
import {
  actorOf,
  authorizeTasks,
  TaskNotFoundError,
} from "@/api/features/tasks/tasks/tasks.service";
import type { Principal } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import prisma from "@/api/lib/prisma";
import { literalUnion } from "@/shared/literal-union";
import {
  isReactionEmoji,
  QUICK_REACTIONS,
  REACTION_EMOJI_MAX_LENGTH,
} from "@/shared/reactions";
import { COMMENT_BODY_MAX_LENGTH } from "@/shared/text-limits";

const taskNotFound = () => new TaskNotFoundError("task");
const CommentIdArg = IdArg('The comment\'s id: 123, "123" or "#123".');
const commentNotFound = () => new CommentNotFoundError();

const ProjectIdArg = IdArg('The project\'s id: 123, "123" or "#123".');
const projectNotFound = () => new TaskNotFoundError("project");
const ReplyToArg = IdArg(
  'The comment to answer: 123, "123" or "#123". A reply to a reply joins the same thread.',
);

interface PreparedComment {
  target: CommentTarget;
  replyTo: bigint | null;
}

// NOTE: The entity is checked first, then the answered comment: it must be one the caller may read
// and on this same entity, or it is not_found.
async function prepareComment(
  principal: Principal,
  target: CommentTarget,
  replyToCommentId: string | number | undefined,
): Promise<PreparedComment> {
  const viewer = viewerOf(principal);
  await authorizeCommentTarget(viewer, target);
  if (replyToCommentId === undefined) return { target, replyTo: null };
  const replyTo = requireToolId(replyToCommentId, commentNotFound);
  await authorizeCommentReader(viewer, replyTo);
  const answered = await prisma.comment.findUnique({
    where: { id: replyTo },
    select: { entityType: true, entityId: true },
  });
  if (!answered) throw commentNotFound();
  if (answered.entityType !== target.type || answered.entityId !== target.id) {
    // NOTE: fazer-ai/projects#1317. A comment a merge or its undo carried between this task and the
    // one it is on is left to the write, which checks again under the comment's lock and answers a
    // conflict naming where it is now; any other comment elsewhere is not_found, as before.
    const moved =
      target.type === "TASK" &&
      answered.entityType === "TASK" &&
      (await mergedBetween(prisma, target.id, answered.entityId));
    if (!moved) throw commentNotFound();
  }
  return { target, replyTo };
}

async function writeComment(
  body: string,
  context: McpToolContext<PreparedComment>,
) {
  const { target, replyTo } = context.prepared;
  const actor = actorOf(context.principal);
  const { withoutAccess, ...comment } =
    replyTo === null
      ? await createComment(
          target,
          body,
          actor,
          writeClient(context),
          {},
          context.changes,
        )
      : await createReply(
          replyTo,
          body,
          actor,
          writeClient(context),
          context.changes,
          target.type === "TASK" ? target.id : undefined,
        );
  return withoutAvatars({
    created: comment,
    mentionedHandles: comment.mentionedHandles,
    withoutAccess,
  });
}

const TASK_COMMENT = defineTool({
  name: "task_comment",
  description: `Comment on a task. The body is markdown; every @handle of an existing, active user outside code is a mention, which subscribes them to the task (an unknown handle stays text). You are subscribed as a commenter. With replyToCommentId, the comment is a reply in that comment's thread: replies are one level deep, so answering a reply adds to the same root, and its parentId is that root; the root's author and whoever replied in the thread hear of it. A deleted comment is not_found, and one that is on another task now (a merge or its undo moved the conversation) is a conflict whose message names that task. Returns { created, mentionedHandles, withoutAccess }: the comment, and the handles it mentioned. ${WITHOUT_ACCESS_NOTE}`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    body: Type.String({ minLength: 1, maxLength: COMMENT_BODY_MAX_LENGTH }),
    replyToCommentId: Type.Optional(ReplyToArg),
  }),
  prepare: async (args, { principal }) =>
    prepareComment(
      principal,
      {
        type: "TASK",
        id: await requireTaskToolId(principal.orgId, args.taskId, taskNotFound),
      },
      args.replyToCommentId,
    ),
  handler: (args, context) => writeComment(args.body, context),
  present: (recorded, { principal }) =>
    visibleMergedFrom(viewerOf(principal), recorded),
});

// NOTE: fazer-ai/projects#495. A project's thread, with the same rules and the same replies as a
// task's: the tool of each only names its own entity.
const PROJECT_COMMENT = defineTool({
  name: "project_comment",
  description: `Comment on a project. The body is markdown; every @handle of an existing, active user outside code is a mention, which subscribes them to the project (an unknown handle stays text). You are subscribed as a commenter. With replyToCommentId, the comment is a reply in that comment's thread: replies are one level deep, so answering a reply adds to the same root, and its parentId is that root; the root's author and whoever replied in the thread hear of it. A deleted comment, or one that is not on this project, is not_found; so is a project you cannot see. Returns { created, mentionedHandles, withoutAccess }: the comment, and the handles it mentioned. ${WITHOUT_ACCESS_NOTE}`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    projectId: ProjectIdArg,
    body: Type.String({ minLength: 1, maxLength: COMMENT_BODY_MAX_LENGTH }),
    replyToCommentId: Type.Optional(ReplyToArg),
  }),
  prepare: async (args, { principal }) =>
    prepareComment(
      principal,
      {
        type: "PROJECT",
        id: await requireProjectToolId(
          principal.orgId,
          args.projectId,
          projectNotFound,
        ),
      },
      args.replyToCommentId,
    ),
  handler: (args, context) => writeComment(args.body, context),
  present: (recorded, { principal }) =>
    visibleMergedFrom(viewerOf(principal), recorded),
});

// NOTE: fazer-ai/projects#265. Who may change a comment, said once for both writes: the same rule
// as `PATCH`/`DELETE /comments/:id` (`mayChange` in comments.service.ts).
const WHO_MAY_CHANGE =
  "You may change a comment you wrote, one your owner wrote, or (as a person) one your own agent wrote; not one another agent of your owner wrote. An admin-scope key may change any. Anyone else gets forbidden; a deleted comment, or one on a task you cannot see, is not_found.";

const COMMENT_FIELDS =
  "{ id, entityType, entityId, parentId, authorId, author: { id, handle, name, kind, avatarUrl, ownerId }, authorVia, body, mentionUserIds, mentionedHandles, editedAt, editedBy: { id, handle, name, kind } | null, createdAt, updatedAt, mergedFrom: { id } | null }";

const TASK_COMMENTS = defineTool({
  name: "task_comments",
  description: `A task's root comments, oldest first: { data: [root], total, limit, offset }, where total, limit and offset count roots. Each comment is ${COMMENT_FIELDS}; parentId is the root a reply answers, null for a root; mergedFrom names the task a merge brought the comment from. Each root also carries replies (its newest ${REPLIES_SHOWN}, oldest first), repliesCount (all of them: read the rest with comment_replies) and deleted: a root deleted while it has replies stays as deleted: true with an empty body; other deleted comments are left out. editedBy is who made the last edit (not always the author: a person and their agents may change each other's comments), null when it was never edited. limit defaults to ${COMMENTS_DEFAULT_LIMIT}, at most ${COMMENTS_MAX_LIMIT}. Same answer as GET /api/v1/tasks/:id/comments.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    taskId: TaskIdArg,
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: COMMENTS_MAX_LIMIT }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_PAGINATION_OFFSET }),
    ),
  }),
  handler: async (args, { principal }) => {
    const page = await listComments(
      viewerOf(principal),
      {
        type: "TASK",
        id: await requireTaskToolId(principal.orgId, args.taskId, taskNotFound),
      },
      {
        limit: args.limit ?? COMMENTS_DEFAULT_LIMIT,
        offset: args.offset ?? 0,
      },
    );
    if (!page) throw taskNotFound();
    return page;
  },
});

const PROJECT_COMMENTS = defineTool({
  name: "project_comments",
  description: `A project's root comments, oldest first: { data: [root], total, limit, offset }, where total, limit and offset count roots. Each comment is ${COMMENT_FIELDS}; parentId is the root a reply answers, null for a root; mergedFrom names the task a merge brought the comment from. Each root also carries replies (its newest ${REPLIES_SHOWN}, oldest first), repliesCount (all of them: read the rest with comment_replies) and deleted: a root deleted while it has replies stays as deleted: true with an empty body; other deleted comments are left out. A project you cannot see is not_found. limit defaults to ${COMMENTS_DEFAULT_LIMIT}, at most ${COMMENTS_MAX_LIMIT}. Same answer as GET /api/v1/projects/:id/comments.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    projectId: ProjectIdArg,
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: COMMENTS_MAX_LIMIT }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_PAGINATION_OFFSET }),
    ),
  }),
  handler: async (args, { principal }) => {
    const page = await listComments(
      viewerOf(principal),
      {
        type: "PROJECT",
        id: await requireProjectToolId(
          principal.orgId,
          args.projectId,
          projectNotFound,
        ),
      },
      {
        limit: args.limit ?? COMMENTS_DEFAULT_LIMIT,
        offset: args.offset ?? 0,
      },
    );
    if (!page) throw projectNotFound();
    return page;
  },
});

// NOTE: fazer-ai/projects#458. Every reply of a root, for a thread whose repliesCount is past what
// task_comments carries.
const COMMENT_REPLIES = defineTool({
  name: "comment_replies",
  description: `Every reply of a root comment, oldest first, without deleted ones: { data: [comment], total, limit, offset }, each ${COMMENT_FIELDS}. A reply, a root deleted with no reply left, or a comment on a task you cannot see is not_found. limit defaults to ${COMMENTS_DEFAULT_LIMIT}, at most ${COMMENTS_MAX_LIMIT}. Same answer as GET /api/v1/comments/:id/replies.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    commentId: CommentIdArg,
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: COMMENTS_MAX_LIMIT }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_PAGINATION_OFFSET }),
    ),
  }),
  handler: async (args, { principal }) => {
    const page = await listReplies(
      viewerOf(principal),
      requireToolId(args.commentId, commentNotFound),
      {
        limit: args.limit ?? COMMENTS_DEFAULT_LIMIT,
        offset: args.offset ?? 0,
      },
    );
    if (!page) throw commentNotFound();
    return page;
  },
});

const COMMENT_UPDATE = defineTool({
  name: "comment_update",
  description: `Rewrite a comment's body (markdown). ${WHO_MAY_CHANGE} Stamps editedAt and editedBy and reads the mentions again: only a mention the edit ADDS subscribes that user and notifies them; the people it already named are not pinged again. The same body again changes nothing. Returns { before, after, mentionedHandles, notifications, withoutAccess }: the comment as it was and as it is now, the handles it mentions now, and what taking a mention out did to the notifications it had caused, already done when this returns ([] when no mention was taken out). Each is { handle, channel, outcome }: channel WEB, PUSH or EMAIL (null for not_sent); outcome removed (unread web notification, gone from the Inbox), kept_read (already read: it stays, without the excerpt), kept_as_comment (the person follows the task for another reason, or is in the thread of the reply, and keeps it as a comment notification), not_sent (no notification of this mention was written, and none will be; someone who follows the task still hears of the comment itself, as of any comment), pushed (a Web Push that already reached the person's device: it cannot be taken back), emailed (an email that already went out: it cannot be taken back either). ${WITHOUT_ACCESS_NOTE} Here only of the mentions the edit adds. Same rules as PATCH /api/v1/comments/:id.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    commentId: CommentIdArg,
    body: Type.String({ minLength: 1, maxLength: 50_000 }),
    taskId: Type.Optional(
      IdArg(
        "The task you saw the comment on. When given, the edit is refused (conflict) if a merge or its undo moved the conversation to another task since; the message names where it is now.",
      ),
    ),
  }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.commentId, commentNotFound);
    await authorizeComment(viewerOf(principal), id);
    return {
      id,
      taskId:
        args.taskId === undefined
          ? undefined
          : await requireTaskToolId(principal.orgId, args.taskId, () =>
              taskNotFound(),
            ),
    };
  },
  handler: async (args, context) => {
    const { before, after, notifications, withoutAccess } = await updateComment(
      context.prepared.id,
      args.body,
      actorOf(context.principal),
      writeClient(context),
      context.changes,
      context.prepared.taskId,
    );
    return withoutAvatars({
      before,
      after,
      mentionedHandles: after.mentionedHandles,
      notifications,
      withoutAccess,
    });
  },
  present: (recorded, { principal }) =>
    visibleMergedFrom(viewerOf(principal), recorded),
});

// NOTE: fazer-ai/projects#454. A box of a comment, by whoever may edit it.
const COMMENT_CHECKLIST_TOGGLE = defineTool({
  name: "comment_checklist_toggle",
  description: `Tick or untick one box of a comment, without rewriting the comment. ${WHO_MAY_CHANGE} ${CHECKLIST_TOOL_NOTE} It is an edit (editedAt, comment.updated). Returns { before, after }. Same rules as POST /api/v1/comments/:id/checkbox.`,
  mode: "write",
  scope: "write",
  input: Type.Object({ commentId: CommentIdArg, ...ChecklistArgs }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.commentId, commentNotFound);
    await authorizeComment(viewerOf(principal), id);
    return id;
  },
  handler: async (args, context) => {
    const { before, after } = await toggleCommentChecklistItem(
      context.prepared,
      { index: args.index, checked: args.checked, text: args.text },
      actorOf(context.principal),
      writeClient(context),
      context.changes,
    );
    return withoutAvatars({ before, after });
  },
  present: (recorded, { principal }) =>
    visibleMergedFrom(viewerOf(principal), recorded),
});

// NOTE: fazer-ai/projects#407. Reactions, as REST has them: the same check before the ledger and the
// same write.
const COMMENT_REACT = defineTool({
  name: "comment_react",
  description: `React to a comment with an emoji, as yourself, or take your reaction back with remove: true. Any one emoji (a skin tone, a flag or a sequence included; the quick ones are ${QUICK_REACTIONS.join(" ")}); anything else is invalid_arguments. Reactions come in the order of each emoji's oldest reaction still there. Anyone who can see the comment may react, once per emoji; adding one already there, or removing one that is not, changes nothing. It notifies nobody. Returns { before, after }: the comment, with its reactions ([{ emoji, count, users }]). Same rules as POST and DELETE /api/v1/comments/:id/reactions.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    commentId: CommentIdArg,
    emoji: Type.String({ minLength: 1, maxLength: REACTION_EMOJI_MAX_LENGTH }),
    remove: Type.Optional(Type.Boolean()),
  }),
  prepare: async (args, { principal }) => {
    if (!isReactionEmoji(args.emoji)) {
      throw new McpToolError(
        "invalid_arguments",
        translate("errors.commentReactionEmoji", "A reaction is one emoji"),
        REFUSAL_CODES.text.commentReactionEmoji,
      );
    }
    const id = requireToolId(args.commentId, commentNotFound);
    await authorizeCommentReader(viewerOf(principal), id);
    return id;
  },
  handler: async (args, context) =>
    withoutAvatars(
      await reactToComment(
        context.prepared,
        args.emoji,
        args.remove !== true,
        actorOf(context.principal),
        writeClient(context),
        context.changes,
      ),
    ),
  present: (recorded, { principal }) =>
    visibleMergedFrom(viewerOf(principal), recorded),
});

const COMMENT_DELETE = defineTool({
  name: "comment_delete",
  description: `Delete a comment: it leaves the task's comments and answers not_found from then on, while the task's activity keeps an excerpt. ${WHO_MAY_CHANGE} Returns { before, after: null, notifications }: the comment as it was, and what the deletion did to each notification the comment caused, already done when this returns ([] when it caused none). Each is { handle, channel, outcome }: channel WEB, PUSH or EMAIL (null for not_sent); outcome removed (unread web notification, gone from the Inbox), kept_read (already read: it stays, without the excerpt), kept_as_comment (the person follows the task for another reason, or is in the thread of the reply, and keeps it as a comment notification), not_sent (no notification of this mention was written, and none will be; someone who follows the task still hears of the comment itself, as of any comment), pushed (a Web Push that already reached the person's device: it cannot be taken back), emailed (an email that already went out: it cannot be taken back either). Same rules as DELETE /api/v1/comments/:id.`,
  mode: "write",
  scope: "write",
  input: Type.Object({ commentId: CommentIdArg }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.commentId, commentNotFound);
    await authorizeComment(viewerOf(principal), id);
    return id;
  },
  handler: async (_args, context) => {
    const { before, notifications } = await deleteComment(
      context.prepared,
      actorOf(context.principal),
      writeClient(context),
      context.changes,
    );
    return withoutAvatars({ before, after: null, notifications });
  },
  present: (recorded, { principal }) =>
    visibleMergedFrom(viewerOf(principal), recorded),
});

const TASK_LINK = defineTool({
  name: "task_link",
  description:
    "Link two tasks: taskId <kind> toTaskId. kind is RELATED, SUBTASK_OF, BLOCKS, PRECEDES, DUPLICATE_OF, COPIED_FROM, REFERENCES, or an inverse (PARENT_OF, BLOCKED_BY, FOLLOWS, DUPLICATED_BY, COPIED_TO, REFERENCED_BY), stored as its canonical kind with the sides swapped. A link to itself and a SUBTASK_OF that closes a cycle are refused. The link reads from taskId's side: { id, kind, direction, task: { id, title, projectId, doneAt }, createdAt }. Returns { before, after }: before is null for a new link and the same link when it already existed in either spelling.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    kind: literalUnion(LINK_KIND_INPUTS),
    toTaskId: TaskIdArg,
  }),
  prepare: async (args, { principal }) => {
    const id = await requireTaskToolId(
      principal.orgId,
      args.taskId,
      taskNotFound,
    );
    const toTaskId = await requireTaskToolId(
      principal.orgId,
      args.toTaskId,
      taskNotFound,
    );
    await authorizeTasks(viewerOf(principal), [id, toTaskId]);
    return { id, toTaskId };
  },
  handler: async (args, context) => {
    const { created, link } = await createTaskLink(
      context.prepared.id,
      { toTaskId: context.prepared.toTaskId, kind: args.kind },
      actorOf(context.principal),
      writeClient(context),
      context.changes,
    );
    return { before: created ? null : link, after: link };
  },
});

const TASK_UNLINK = defineTool({
  name: "task_unlink",
  description:
    "Remove a link between two tasks, from either of them: taskId is one end, linkId the link's id as task_get shows it in links. A link that is not taskId's, or whose other task you cannot see, is not_found. Returns { before, after: null }, before read from taskId's side like task_link's after. Same as DELETE /api/v1/tasks/:id/links/:linkId.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    linkId: IdArg("The link's id, from the task's links (task_get)."),
  }),
  // NOTE: everything is read here, outside the ledger's transaction. reauthorizeLinkDeletion runs on
  // a replay too, as on the REST DELETE, and reads a deleted link from its activities, so a replay
  // never hands a recorded `before` to a key that can no longer see the other task (Codex r1 on
  // #588). A link already gone is `before: null`; a fresh call with nothing to remove is refused by
  // the handler.
  prepare: async (args, { principal }) => {
    const id = await requireTaskToolId(
      principal.orgId,
      args.taskId,
      taskNotFound,
    );
    const linkId = requireToolId(args.linkId, () => new LinkNotFoundError());
    const viewer = viewerOf(principal);
    await authorizeTasks(viewer, [id]);
    await reauthorizeLinkDeletion(viewer, id, linkId);
    const before =
      (await listTaskLinks(viewer, id))?.find(
        (link) => link.id === linkId.toString(),
      ) ?? null;
    return { id, linkId, before };
  },
  handler: async (_args, context) => {
    const { id, linkId, before } = context.prepared;
    if (!before) throw new LinkNotFoundError();
    await deleteTaskLink(
      id,
      linkId,
      actorOf(context.principal),
      writeClient(context),
      context.changes,
    );
    return { before, after: null };
  },
});

const SUBSCRIBER_FIELDS =
  "{ user: { id, handle, name, kind, owner }, reason, reasons, createdAt }";

// NOTE: The subscription as it is now, read inside the write's transaction, then the same service the
// REST PUT or DELETE calls, so `before` and `after` bracket exactly that write. It is the caller's own,
// or another person's (fazer-ai/projects#736).
async function writeSubscription(
  entity: SubscribedEntity,
  unsubscribe: boolean,
  context: McpToolContext<unknown>,
  write: {
    subscribe: typeof subscribeToTask;
    unsubscribe: typeof unsubscribeFromTask;
  },
  userId = actorOf(context.principal).viewer.userId,
) {
  const tx = writeClient(context);
  const actor = actorOf(context.principal);
  const { changes } = context;
  const before = await readSubscriber(tx, entity, userId);
  if (unsubscribe) {
    await write.unsubscribe(entity.id, actor, tx, userId, changes);
    return withoutAvatars({ before, after: null });
  }
  const after = await write.subscribe(entity.id, actor, tx, userId, changes);
  return withoutAvatars({ before, after });
}

const TASK_SUBSCRIBERS = defineTool({
  name: "task_subscribers",
  description: `Who follows a task, oldest subscription first, active users only: { data: [subscriber] }, each ${SUBSCRIBER_FIELDS}. reasons are every reason the person follows it (AUTHOR, ASSIGNEE, COMMENTER, MENTIONED, MANUAL) in the order they were acquired, and reason is the most recent. This is the list a new comment on the task is announced to. A task you cannot see is not_found. Same answer as GET /api/v1/tasks/:id/subscribers.`,
  mode: "read",
  scope: "read",
  input: Type.Object({ taskId: TaskIdArg }),
  handler: async (args, { principal }) => {
    const data = await listTaskSubscribers(
      viewerOf(principal),
      await requireTaskToolId(principal.orgId, args.taskId, taskNotFound),
    );
    if (!data) throw taskNotFound();
    return withoutAvatars({ data });
  },
});

const personNotFound = (entity: SubscribedEntity) => () =>
  new TaskNotFoundError(entity.type === "TASK" ? "person" : "project_person");

// NOTE: handles are looked up across organizations, so one from outside this organization that is not on
// the task's list, or the project's, answers as an unknown one, on the way out too, where nothing else checks the person.
async function followerNamed(
  args: { personId?: string | number; personHandle?: string },
  entity: SubscribedEntity,
  context: McpToolContext<unknown>,
): Promise<bigint | undefined> {
  if (args.personId !== undefined)
    return requireToolId(args.personId, personNotFound(entity));
  if (args.personHandle === undefined) return undefined;
  const tx = writeClient(context);
  const id = await idOfHandle(args.personHandle, tx);
  if (id === null) throw personNotFound(entity)();
  const member = await tx.user.count({
    where: { AND: [{ id }, memberWhere(context.principal.orgId)] },
  });
  if (member === 0 && !(await readSubscriber(tx, entity, id)))
    throw personNotFound(entity)();
  return id;
}

const PERSON_ARGS = {
  personId: Type.Optional(
    IdArg("The person or agent to add or remove, by user id."),
  ),
  personHandle: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        "The person or agent to add or remove, by handle, with or without the @.",
    }),
  ),
};

function requireOnePerson(args: {
  personId?: unknown;
  personHandle?: unknown;
}): void {
  if (args.personId !== undefined && args.personHandle !== undefined) {
    throw new McpToolError(
      "invalid_arguments",
      translate(
        "errors.mcpFollower",
        "Name the person with personId or personHandle, not both",
      ),
    );
  }
}

const TASK_SUBSCRIBE = defineTool({
  name: "task_subscribe",
  description: `Follow a task yourself, with the reason MANUAL kept next to any reason you already had, or stop following it with unsubscribe: true, whatever your reasons (a later assignment, mention or comment subscribes you again). With personId or personHandle, one of them, the same for someone else: a person or an agent, who must see the task to be added; the task's activity says who did it. Both are idempotent. Returns { before, after }: the subscription, ${SUBSCRIBER_FIELDS}, or null when that person does not follow the task (after is always null for unsubscribe). A task you cannot see, and a person who is unknown or cannot see it, is not_found. Same rules as PUT and DELETE /api/v1/tasks/:id/subscription, and /api/v1/tasks/:id/subscribers/:userId for someone else.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    unsubscribe: Type.Optional(Type.Boolean()),
    ...PERSON_ARGS,
  }),
  prepare: async (args, { principal }) => {
    requireOnePerson(args);
    const id = await requireTaskToolId(
      principal.orgId,
      args.taskId,
      taskNotFound,
    );
    await authorizeTasks(viewerOf(principal), [id]);
    return id;
  },
  handler: async (args, context) => {
    const entity: SubscribedEntity = { type: "TASK", id: context.prepared };
    return writeSubscription(
      entity,
      args.unsubscribe === true,
      context,
      { subscribe: subscribeToTask, unsubscribe: unsubscribeFromTask },
      await followerNamed(args, entity, context),
    );
  },
});

const PROJECT_SUBSCRIBERS = defineTool({
  name: "project_subscribers",
  description: `Who follows a project's comment thread, oldest subscription first, active users only: { data: [subscriber] }, each ${SUBSCRIBER_FIELDS}. reasons are every reason the person follows it (COMMENTER, MENTIONED, MANUAL) in the order they were acquired, and reason is the most recent. This is the list a new comment on the project is announced to; it says nothing about the project's tasks, each of which has its own (task_subscribers). A project you cannot see is not_found. Same answer as GET /api/v1/projects/:id/subscribers.`,
  mode: "read",
  scope: "read",
  input: Type.Object({ projectId: ProjectIdArg }),
  handler: async (args, { principal }) => {
    const data = await listProjectSubscribers(
      viewerOf(principal),
      await requireProjectToolId(
        principal.orgId,
        args.projectId,
        projectNotFound,
      ),
    );
    if (!data) throw projectNotFound();
    return withoutAvatars({ data });
  },
});

const PROJECT_SUBSCRIBE = defineTool({
  name: "project_subscribe",
  description: `Follow a project's comment thread yourself, with the reason MANUAL kept next to any reason you already had, or leave it with unsubscribe: true, whatever your reasons (a later comment or mention subscribes you again). With personId or personHandle, one of them, the same for someone else: a person or an agent, who must see the project to be added; changes_since says who did it. It does not touch any subscription to the project's tasks. Both are idempotent. Returns { before, after }: the subscription, ${SUBSCRIBER_FIELDS}, or null when that person does not follow the project (after is always null for unsubscribe). A project you cannot see, and a person who is unknown or cannot see it, is not_found. Same rules as PUT and DELETE /api/v1/projects/:id/subscription, and /api/v1/projects/:id/subscribers/:userId for someone else.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    projectId: ProjectIdArg,
    unsubscribe: Type.Optional(Type.Boolean()),
    ...PERSON_ARGS,
  }),
  prepare: async (args, { principal }) => {
    requireOnePerson(args);
    const id = await requireProjectToolId(
      principal.orgId,
      args.projectId,
      projectNotFound,
    );
    await authorizeProjectSubscription(viewerOf(principal), id);
    return id;
  },
  handler: async (args, context) => {
    const entity: SubscribedEntity = { type: "PROJECT", id: context.prepared };
    return writeSubscription(
      entity,
      args.unsubscribe === true,
      context,
      { subscribe: subscribeToProject, unsubscribe: unsubscribeFromProject },
      await followerNamed(args, entity, context),
    );
  },
});

export const COLLABORATION_TOOLS = [
  TASK_COMMENT,
  TASK_COMMENTS,
  PROJECT_COMMENT,
  PROJECT_COMMENTS,
  COMMENT_REPLIES,
  COMMENT_UPDATE,
  COMMENT_CHECKLIST_TOGGLE,
  COMMENT_DELETE,
  COMMENT_REACT,
  TASK_LINK,
  TASK_UNLINK,
  TASK_SUBSCRIBERS,
  TASK_SUBSCRIBE,
  PROJECT_SUBSCRIBERS,
  PROJECT_SUBSCRIBE,
];
