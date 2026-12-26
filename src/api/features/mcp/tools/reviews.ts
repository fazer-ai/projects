import { Type } from "@sinclair/typebox";
import {
  IdArg,
  idOfHandle,
  requireToolId,
} from "@/api/features/mcp/tools/args";
import {
  TASK_WRITE_ANSWER,
  WITHOUT_ACCESS_NOTE,
} from "@/api/features/mcp/tools/compact-task";
import { defineTool, McpToolError } from "@/api/features/mcp/tools/define";
import {
  existingTask,
  reauthorizeTaskSnapshot,
  TaskIdArg,
} from "@/api/features/mcp/tools/tasks";
import {
  ReviewConflictError,
  ReviewRuleError,
} from "@/api/features/tasks/reviews/reviews.rules";
import {
  approveReview,
  cancelReview,
  nudgeReview,
  requestReview,
  requestReviewChanges,
} from "@/api/features/tasks/reviews/reviews.service";
import { actorOf } from "@/api/features/tasks/tasks/tasks.service";
import { translate } from "@/api/lib/i18n";
import { literalUnion } from "@/shared/literal-union";
import { REVIEW_ON_APPROVE } from "@/shared/reviews";
import { COMMENT_BODY_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: Review requests over MCP (fazer-ai/projects#259), each the REST route of the same name over
// the same service, in the same phases as the task tools: the task parsed and reauthorized for the
// key asking now on every call, `before` read there, and the write in the ledger's transaction.

const WHO_NOTE =
  "A request is with a person: you answer for your owner (and they for you), and nobody else can, an admin included.";

const unknownApprover = () => new ReviewRuleError("review_unknown_approver");

// NOTE: an answer names the request it is for (Codex r5 on fazer-ai/projects#262): required to
// approve and to ask for changes, which end a request for good, optional to cancel.
const REVIEW_ID_NOTE =
  "reviewId is the review.id you read on the task (task_get, views_reviews): if the task's open request is another one by now, nothing is written and the call is a conflict, so read the task again.";
const ReviewIdArg = IdArg(
  "The review.id of the request being answered, as task_get shows it.",
);
const staleRequest = () => new ReviewConflictError("changed");

const TASK_REVIEW_REQUEST = defineTool({
  name: "task_review_request",
  description: `Ask someone to approve a task whose work is done: the task stays open, marked as under review with that person (task_get's review), and leaves Today for whoever is assigned or asked until it is answered. Name the approver by approverId or approverHandle (@ana or ana), one of them: a person or an agent who can see the task. Refused (unprocessable) for yourself, for someone who cannot see the task (asking grants no access) and on a closed task; conflict while another request is open. You may ask your own owner. onApprove says what approving will do: complete (the approval completes the task, as the approver; a recurring task records the occurrence and rolls) or return (the request ends as approved and the task stays open, back with you, and you are told). Leave it out and it is return when you (or your owner) are one of the task's assignees, complete otherwise; say complete when nothing is left to do after the review, return when a step remains (sending what was reviewed, for instance). Returns ${TASK_WRITE_ANSWER}; task.review.onApprove is what was decided.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    approverId: Type.Optional(IdArg("The approver's user id.")),
    approverHandle: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 64,
        description: "The approver's handle, with or without the @.",
      }),
    ),
    note: Type.Optional(
      Type.String({
        maxLength: 2000,
        description: "What to look at, shown to the approver.",
      }),
    ),
    onApprove: Type.Optional(
      Object.assign(literalUnion(REVIEW_ON_APPROVE), {
        description:
          "What approving does: complete (completes the task) or return (leaves it open, back with you). Default: return when you or your owner are assigned to the task, complete otherwise.",
      }),
    ),
  }),
  prepare: async (args, { principal }) => {
    if (
      (args.approverId === undefined) ===
      (args.approverHandle === undefined)
    ) {
      throw new McpToolError(
        "invalid_arguments",
        translate(
          "errors.mcpReviewApprover",
          "Name the approver with approverId or approverHandle, one of them",
        ),
      );
    }
    return existingTask(principal, args.taskId);
  },
  handler: async (args, { principal, client, changes, prepared }) => {
    // NOTE: a handle nobody has is the same refusal as an id nobody has, and nothing else is: an
    // error of the lookup itself goes up as it is (Codex r11 on fazer-ai/projects#262).
    const approverId =
      args.approverHandle === undefined
        ? requireToolId(args.approverId ?? "", unknownApprover)
        : await idOfHandle(args.approverHandle, client);
    if (approverId === null) throw unknownApprover();
    return {
      before: prepared.before,
      after: await requestReview(
        prepared.id,
        { approverId, note: args.note, onApprove: args.onApprove },
        actorOf(principal),
        client,
        changes,
      ),
    };
  },
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

const TASK_REVIEW_APPROVE = defineTool({
  name: "task_review_approve",
  description: `Approve a task that is waiting on your review (views_reviews with waitingOn me lists them). What approving does was declared by whoever asked, and the task says it before you act (review.onApprove in task_get and views_reviews): complete completes the task as you, exactly like task_complete (a recurring task records the occurrence and rolls to its next date with no request, rolled is { previousDueAt, nextDueAt }, null for a plain task, and task_reopen undoes it); return ends the request as approved and leaves the task open, on the same occurrence and with its assignees, back with whoever asked, who is told (rolled is null). forbidden unless the request is with you; conflict when the task has no open request. ${WHO_NOTE} Returns ${TASK_WRITE_ANSWER}, plus rolled and effect, which of the two was applied. ${REVIEW_ID_NOTE}`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    reviewId: ReviewIdArg,
    note: Type.Optional(Type.String({ maxLength: 5000 })),
  }),
  prepare: (args, { principal }) => existingTask(principal, args.taskId),
  handler: async (args, { principal, client, changes, prepared }) => {
    const { task, rolled, effect } = await approveReview(
      prepared.id,
      {
        reviewId: requireToolId(args.reviewId, staleRequest),
        note: args.note,
      },
      actorOf(principal),
      client,
      changes,
    );
    return { before: prepared.before, after: task, rolled, effect };
  },
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

const TASK_REVIEW_REQUEST_CHANGES = defineTool({
  name: "task_review_request_changes",
  description: `Send a task that is waiting on your review back for changes. comment is required and says what to change: it is written as a comment on the task, the request is cleared and the task stays open with its assignees, who are notified along with whoever asked. Nothing is completed and a recurring task does not roll. forbidden unless the request is with you; conflict when the task has no open request. ${WHO_NOTE} Returns ${TASK_WRITE_ANSWER}, plus comment and withoutAccess. ${WITHOUT_ACCESS_NOTE} ${REVIEW_ID_NOTE}`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    reviewId: ReviewIdArg,
    comment: Type.String({
      minLength: 1,
      maxLength: COMMENT_BODY_MAX_LENGTH,
      description: "Markdown; what has to change.",
    }),
  }),
  prepare: (args, { principal }) => existingTask(principal, args.taskId),
  handler: async (args, { principal, client, changes, prepared }) => {
    const {
      task,
      comment: { withoutAccess, ...comment },
    } = await requestReviewChanges(
      prepared.id,
      {
        reviewId: requireToolId(args.reviewId, staleRequest),
        comment: args.comment,
      },
      actorOf(principal),
      client,
      changes,
    );
    return { before: prepared.before, after: task, comment, withoutAccess };
  },
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

const TASK_REVIEW_CANCEL = defineTool({
  name: "task_review_cancel",
  description: `Cancel a review request you (or your owner, or another of their agents) made: the task goes back to being plain open work and the approver is told it is no longer needed. forbidden for anyone else's request. With no open request the task comes back unchanged. Returns ${TASK_WRITE_ANSWER}. reviewId is optional here: sent, the open request has to be that one, or the call is a conflict and nothing is cancelled.`,
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    reviewId: Type.Optional(ReviewIdArg),
  }),
  prepare: (args, { principal }) => existingTask(principal, args.taskId),
  handler: async (args, { principal, client, changes, prepared }) => ({
    before: prepared.before,
    after: await cancelReview(
      prepared.id,
      actorOf(principal),
      client,
      changes,
      args.reviewId === undefined
        ? undefined
        : requireToolId(args.reviewId, staleRequest),
    ),
  }),
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

const TASK_REVIEW_NUDGE = defineTool({
  name: "task_review_nudge",
  description: `Tell the approver again about a review request you (or your owner, or another of their agents) made, when it has been sitting: they are notified once more, as from you. forbidden for anyone else's request; conflict when the task has no open request, and when the approver was already told about it today (the day it was made, a reminder, an earlier nudge): one signal a day, and that refusal carries nudgeAvailableAt, the start of the approver's next day, when one can go again. The app reminds the approver on its own every 2 business days and tells you after 5. Returns ${TASK_WRITE_ANSWER}, with nothing changed. ${REVIEW_ID_NOTE}`,
  mode: "write",
  scope: "write",
  input: Type.Object({ taskId: TaskIdArg, reviewId: ReviewIdArg }),
  prepare: (args, { principal }) => existingTask(principal, args.taskId),
  handler: async (args, { principal, client, changes, prepared }) => ({
    before: prepared.before,
    after: await nudgeReview(
      prepared.id,
      { reviewId: requireToolId(args.reviewId, staleRequest) },
      actorOf(principal),
      client,
      changes,
    ),
  }),
  present: (recorded, { principal }) =>
    reauthorizeTaskSnapshot(recorded, principal),
});

export const REVIEW_TOOLS = [
  TASK_REVIEW_REQUEST,
  TASK_REVIEW_APPROVE,
  TASK_REVIEW_REQUEST_CHANGES,
  TASK_REVIEW_CANCEL,
  TASK_REVIEW_NUDGE,
];
