import { type Context, t } from "elysia";
import {
  AttachmentNotFoundError,
  type AttachmentRule,
  AttachmentRuleError,
  AttachmentTooLargeError,
  StorageQuotaError,
} from "@/api/features/attachments/attachments.service";
import { AttachmentsUnavailableError } from "@/api/features/attachments/attachments.storage";
import { publishTaskChange } from "@/api/features/realtime/realtime.service";
import {
  CommentBodyBlankError,
  CommentChecklistConflictError,
  CommentForbiddenError,
  CommentMovedError,
  CommentNotFoundError,
  CommentReactionEmojiError,
} from "@/api/features/tasks/comments/comments.service";
import {
  LabelNotFoundError,
  LabelTitleBlankError,
  LabelTitleTakenError,
} from "@/api/features/tasks/labels/labels.service";
import type { TaskLinkView } from "@/api/features/tasks/links/links.read";
import { LinkRuleError } from "@/api/features/tasks/links/links.rules";
import { LinkNotFoundError } from "@/api/features/tasks/links/links.service";
import {
  type ProjectViewer,
  viewerOf,
} from "@/api/features/tasks/projects/projects.service";
import {
  RecurrenceRuleError,
  type RecurrenceRuleName,
} from "@/api/features/tasks/recurrence/recurrence.rules";
import {
  ReminderNotFoundError,
  type ReminderRule,
  ReminderRuleError,
} from "@/api/features/tasks/reminders/reminders.service";
import {
  ReviewConflictError,
  ReviewForbiddenError,
  type ReviewRule,
  ReviewRuleError,
} from "@/api/features/tasks/reviews/reviews.rules";
import {
  type StatusRule,
  StatusRuleError,
} from "@/api/features/tasks/statuses/statuses.service";
import { REFUSAL_CODES } from "@/api/features/tasks/tasks/refusal-codes";
import { IdSetConflictError } from "@/api/features/tasks/tasks/tasks.rules";
import {
  hideUnreadableAgentSessions,
  reauthorizeReplayedLinks,
  type TaskChange,
  TaskChecklistConflictError,
  TaskConflictError,
  TaskMergeError,
  TaskMergeForbiddenError,
  type TaskMergeRule,
  TaskNotFoundError,
  type TaskRule,
  TaskRuleError,
} from "@/api/features/tasks/tasks/tasks.service";
import {
  ProjectForWorkflowNotFoundError,
  WorkflowForbiddenError,
  WorkflowNotFoundError,
  type WorkflowRule,
  WorkflowRuleError,
} from "@/api/features/tasks/workflows/workflows.service";
import { presentCommitted } from "@/api/lib/after-commit";
import type { Principal } from "@/api/lib/auth";
import { idOfNumber, idsOfNumbers } from "@/api/lib/entity-numbers";
import { requestLocale, translate } from "@/api/lib/i18n";
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  withRequestIdempotency,
} from "@/api/lib/idempotency";
import { docText, errors } from "@/api/lib/openapi";
import type { TransactionClient } from "@/api/lib/tx";
import { formatBytes, formatDecimalBytes } from "@/shared/bytes";
import { ID_PATTERN, parseId } from "@/shared/ids";
import {
  RecurrenceSpecError,
  type RecurrenceSpecErrorCode,
} from "@/shared/recurrence/shorthand";
import { KEY_UNUSED_HEADER } from "@/shared/text-limits";

// NOTE: What the task, label and status routes share: the id schema, the refusal of every error
// the three services raise, and the write wrapper (idempotency ledger, then the realtime publish
// once the ledger's transaction has committed).

export const Id = t.String({ pattern: ID_PATTERN });
export const IdParam = t.Object({ id: Id });
export const ID_LIST = t.Array(Id, { maxItems: 200 });

// NOTE: fazer-ai/projects#454. One box of a task list, as the caller saw it.
export const CHECKLIST_TOGGLE = t.Object({
  index: t.Integer({
    minimum: 0,
    maximum: 50_000,
    description: docText(
      "openapi.tasks.checklistToggle.index",
      "Position among Markdown checklist items in document order. Count items in block quotes and nested lists, and skip `[ ]` inside code.",
    ),
  }),
  checked: t.Boolean({
    description: docText(
      "openapi.tasks.checklistToggle.checked",
      "The checkbox state the caller saw before toggling it.",
    ),
  }),
  text: t.String({
    maxLength: 50_000,
    description: docText(
      "openapi.tasks.checklistToggle.text",
      "The item's displayed text as the caller saw it, without Markdown markup.",
    ),
  }),
});

// NOTE: fazer-ai/projects#1512. The rule a write to a merged task is refused by. A 409 with no `code`
// is the idempotency key still running, which the offline queue sends again, so a route whose schema
// leaves `code` out (Elysia then drops it from the answer) keeps that queue stuck.
export function mergedCode() {
  return t.Literal("merged", {
    description: docText(
      "openapi.tasks.mergedCode",
      "`merged`: the task was merged into another one, and nothing is written to a merged task.",
    ),
  });
}

function mergedConflict() {
  return t.Object(
    { error: t.String(), code: t.Optional(mergedCode()) },
    {
      description: docText(
        "openapi.tasks.mergedConflict",
        "Conflict: the task was merged into another one (`merged`), the current state does not allow it, or the idempotency key is still running.",
      ),
    },
  );
}

// NOTE: fazer-ai/projects#727. The 422 of a route that answers through `tasksRefusal`. `code` has to be in
// the schema, or Elysia drops it from the answer, and it is a string rather than a union, so a code left
// out of a list can never turn a refusal into a response that fails its own schema.
export function ruleRefused(description?: string) {
  return {
    422: t.Object(
      {
        error: t.String(),
        code: t.Optional(
          t.String({
            description: docText(
              "openapi.tasks.refusalCode",
              "The rule that refused the request, the same in every language. Left out when the request fails its schema or repeats an Idempotency-Key with another body. The Tasks tag lists the values.",
            ),
          }),
        ),
      },
      {
        description:
          description ??
          docText(
            "openapi.tasks.ruleRefused",
            "Unprocessable: a rule refused the request (`code` names it), or the request failed its schema.",
          ),
      },
    ),
  };
}

function ruleRefusal(error: string, code: string) {
  return { status: 422, error, extra: { code } };
}

// `errors(...)` for a route that writes to a task: its 409 also says `code`, and its 422 too.
export function taskWriteErrors<const S extends readonly number[]>(
  ...statuses: S
) {
  return { ...errors(...statuses), ...ruleRefused(), 409: mergedConflict() };
}

export const CHECKLIST_NOTE = docText(
  "openapi.tasks.flipsOneBoxOfA",
  "Flips one box of a task list (`- [ ] item`, `- [x] item`): `index` is the box's position among the task list items of the markdown in document order, as the markdown parser reads them (a `[ ]` inside code is not an item; one in a quote or a nested list is), `checked` the state the caller saw it in, `text` the item's text as the caller saw it (what `MarkdownView` shows, without the markup). The current markdown is read again under the lock, and only the character between that item's brackets changes. When that item is no longer there as the caller saw it (someone edited in between), nothing is written and the answer is a 409 with `current`.",
);

export const PRECONDITION_NOTE = docText(
  "openapi.tasks.ifupdatedatTheTaskSUpdatedat",
  "`ifUpdatedAt` (the task's `updatedAt` as the caller saw it, an ISO instant compared to the millisecond) makes the PATCH conditional: when the task changed since, nothing is written, not even for a patch that would change nothing, and the answer is a 409 with `current`, the task as it is now.",
);

export const IDEMPOTENCY_NOTE = docText(
  "openapi.tasks.sendIdempotencyKey1To",
  "Send `Idempotency-Key` (1 to {{idempotencyKeyMaxLength}} characters) to make a retry safe: the same key with the same body replays the recorded response with `Idempotent-Replayed: true`.",
  { idempotencyKeyMaxLength: IDEMPOTENCY_KEY_MAX_LENGTH },
);

// NOTE: 404 for anything the caller cannot see (a task, a project, a label, a comment, a link), 403
// for a comment the caller sees but did not write, 409 for a label title that is taken, 422 for a
// rule. Someone else's Inbox is a 422 on purpose, see `docs/projects.md`.
export function tasksRefusal(error: unknown): {
  status: number;
  error: string;
  extra?: Record<string, unknown>;
} | null {
  if (error instanceof TaskNotFoundError) {
    if (error.which === "person")
      return {
        status: 404,
        error: translate(
          "errors.followerNotFound",
          "This person was not found or cannot see the task",
        ),
      };
    if (error.which === "project_person")
      return {
        status: 404,
        error: translate(
          "errors.projectFollowerNotFound",
          "This person was not found or cannot see the project",
        ),
      };
    return error.which === "project"
      ? {
          status: 404,
          error: translate("errors.projectNotFound", "Project not found"),
        }
      : {
          status: 404,
          error: translate("errors.taskNotFound", "Task not found"),
        };
  }
  if (error instanceof TaskConflictError) {
    return {
      status: 409,
      error: translate(
        "errors.taskChangedSince",
        "The task changed since ifUpdatedAt; nothing was saved",
      ),
      extra: { current: error.current },
    };
  }
  if (error instanceof TaskChecklistConflictError) {
    return {
      status: 409,
      error: translate(
        "errors.checklistChanged",
        "That checklist item changed since you saw it; nothing was saved",
      ),
      extra: { current: error.current },
    };
  }
  if (error instanceof CommentMovedError) {
    return {
      status: 409,
      error:
        error.taskNumber === null
          ? translate(
              "errors.commentMovedAway",
              "This conversation was moved to another place by a merge; nothing was saved",
            )
          : translate(
              "errors.commentMoved",
              "This conversation is on task #{{number}} now, after a merge; nothing was saved",
              { number: error.taskNumber },
            ),
      extra: { code: "comment_moved", taskId: error.taskNumber },
    };
  }
  if (error instanceof CommentChecklistConflictError) {
    return {
      status: 409,
      error: translate(
        "errors.checklistChanged",
        "That checklist item changed since you saw it; nothing was saved",
      ),
      extra: { current: error.current },
    };
  }
  if (error instanceof TaskRuleError) {
    return ruleRefusal(
      taskRuleMessage(error.rule),
      REFUSAL_CODES.task[error.rule],
    );
  }
  // NOTE: fazer-ai/projects#1241. The rule by name too, so a client tells "already merged" from
  // "would close a cycle" without reading the sentence.
  if (error instanceof TaskMergeError) {
    return {
      status: 409,
      error: taskMergeMessage(error.rule),
      extra: { code: error.rule },
    };
  }
  if (error instanceof TaskMergeForbiddenError) {
    return {
      status: 403,
      error:
        error.way === "unmerge"
          ? translate(
              "errors.taskUnmergeForbidden",
              "Undoing this merge would show what was written on the task it went into to people who cannot see that task. Only the owner of that task's project or an admin can do it",
            )
          : translate(
              "errors.taskMergeForbidden",
              "This merge would show the task's comments and files to people who cannot see it now. Only the owner of its project or an admin can do it",
            ),
    };
  }
  if (error instanceof ReviewRuleError) {
    return ruleRefusal(
      reviewRuleMessage(error.rule),
      REFUSAL_CODES.review[error.rule],
    );
  }
  if (error instanceof ReviewConflictError) {
    return {
      status: 409,
      error: reviewConflictMessage(error.state),
      ...(error.nudgeAvailableAt && {
        extra: { nudgeAvailableAt: error.nudgeAvailableAt.toISOString() },
      }),
    };
  }
  if (error instanceof ReviewForbiddenError) {
    return {
      status: 403,
      error:
        error.who === "approver"
          ? translate(
              "errors.reviewNotApprover",
              "Only the approver named in the review request can approve it or ask for changes",
            )
          : translate(
              "errors.reviewNotRequester",
              "Only whoever asked for the review can cancel it",
            ),
    };
  }
  if (error instanceof ReminderNotFoundError) {
    return {
      status: 404,
      error: translate("errors.reminderNotFound", "Reminder not found"),
    };
  }
  if (error instanceof ReminderRuleError) {
    // NOTE: fazer-ai/projects#738. The rule by name, so the panel words each one in its own place.
    return ruleRefusal(
      reminderRuleMessage(error.rule),
      REFUSAL_CODES.reminder[error.rule],
    );
  }
  if (error instanceof IdSetConflictError) {
    return {
      status: 422,
      error:
        error.set === "labels"
          ? translate(
              "errors.taskLabelsConflict",
              "labelIds replaces the labels and cannot be combined with addLabelIds or removeLabelIds, and a label cannot be both added and removed",
            )
          : translate(
              "errors.taskAssigneesConflict",
              "assigneeIds replaces the assignees and cannot be combined with addAssigneeIds or removeAssigneeIds, and a person cannot be both added and removed",
            ),
      extra: { code: REFUSAL_CODES.idSet[error.set] },
    };
  }
  if (error instanceof LabelNotFoundError) {
    return {
      status: 404,
      error: translate("errors.labelNotFound", "Label not found"),
    };
  }
  if (error instanceof LabelTitleTakenError) {
    return {
      status: 409,
      error: translate(
        "errors.labelTitleTaken",
        "A label with this title already exists (titles are compared without case)",
      ),
    };
  }
  if (error instanceof LabelTitleBlankError) {
    return {
      status: 422,
      error: translate("errors.labelTitleBlank", "Title cannot be blank"),
      extra: { code: REFUSAL_CODES.text.labelTitleBlank },
    };
  }
  if (error instanceof StatusRuleError) {
    return ruleRefusal(
      statusRuleMessage(error.rule),
      REFUSAL_CODES.status[error.rule],
    );
  }
  if (error instanceof WorkflowNotFoundError) {
    return {
      status: 404,
      error: translate("errors.workflowNotFound", "Workflow not found"),
    };
  }
  if (error instanceof ProjectForWorkflowNotFoundError) {
    return {
      status: 404,
      error: translate("errors.projectNotFound", "Project not found"),
    };
  }
  if (error instanceof WorkflowForbiddenError) {
    return {
      status: 403,
      error: translate(
        "errors.workflowForbidden",
        "Only an admin, or the owner of every project using this workflow, can change it; putting a project on a workflow is for its owner or an admin",
      ),
    };
  }
  if (error instanceof WorkflowRuleError) {
    return ruleRefusal(
      workflowRuleMessage(error.rule),
      REFUSAL_CODES.workflow[error.rule],
    );
  }
  if (error instanceof CommentNotFoundError) {
    return {
      status: 404,
      error: translate("errors.commentNotFound", "Comment not found"),
    };
  }
  if (error instanceof CommentForbiddenError) {
    return {
      status: 403,
      error: translate(
        "errors.commentForbidden",
        "Only the comment's author, the person who owns the agent that wrote it, the author's own agent or an admin can change it",
      ),
    };
  }
  if (error instanceof CommentReactionEmojiError) {
    return {
      status: 422,
      error: translate(
        "errors.commentReactionEmoji",
        "A reaction is one emoji",
      ),
      extra: { code: REFUSAL_CODES.text.commentReactionEmoji },
    };
  }
  if (error instanceof CommentBodyBlankError) {
    return {
      status: 422,
      error: translate("errors.commentBodyBlank", "A comment cannot be blank"),
      extra: { code: REFUSAL_CODES.text.commentBlank },
    };
  }
  if (error instanceof LinkNotFoundError) {
    return {
      status: 404,
      error: translate("errors.linkNotFound", "Link not found"),
    };
  }
  if (error instanceof LinkRuleError) {
    return {
      status: 422,
      error:
        error.rule === "self_link"
          ? translate("errors.linkSelf", "A task cannot be linked to itself")
          : translate(
              "errors.linkCycle",
              "This SUBTASK_OF would make a task a subtask of itself",
            ),
      extra: { code: REFUSAL_CODES.link[error.rule] },
    };
  }
  if (error instanceof AttachmentsUnavailableError) {
    return {
      status: 503,
      error: translate(
        "errors.attachmentsNotConfigured",
        "File attachments are not configured on this server",
      ),
    };
  }
  if (error instanceof AttachmentNotFoundError) {
    return {
      status: 404,
      error: translate("errors.attachmentNotFound", "Attachment not found"),
    };
  }
  if (error instanceof StorageQuotaError) {
    const locale = requestLocale();
    return {
      status: 413,
      error: translate(
        "errors.storageQuota",
        "This organization's files already take {{used}} of the {{allowed}} it may use, and this one does not fit. Nothing was removed; free up space to upload again.",
        {
          used: formatDecimalBytes(Number(error.usedBytes), locale),
          allowed: formatDecimalBytes(Number(error.allowedBytes), locale),
        },
      ),
      extra: {
        code: "storage_quota",
        usedBytes: Number(error.usedBytes),
        allowedBytes: Number(error.allowedBytes),
      },
    };
  }
  if (error instanceof AttachmentTooLargeError) {
    const limit = formatBytes(error.limitBytes, requestLocale());
    return error.path === "inline"
      ? {
          status: 413,
          error: translate(
            "errors.attachmentInlineTooLarge",
            "Over the {{limit}} limit of attachment_upload, which carries the bytes inside the call. Use attachment_upload_begin, run the curl line it returns, then attachment_upload_complete",
            { limit },
          ),
        }
      : {
          status: 413,
          error: translate(
            "errors.attachmentTooLarge",
            "The file is over the {{limit}} limit per attachment",
            { limit },
          ),
        };
  }
  if (error instanceof AttachmentRuleError) {
    const code = REFUSAL_CODES.attachment[error.rule];
    const message = attachmentRuleMessage(error.rule);
    return code === null
      ? { status: 409, error: message }
      : ruleRefusal(message, code);
  }
  if (error instanceof RecurrenceRuleError) {
    const code = REFUSAL_CODES.recurrence[error.rule];
    const message = recurrenceRuleMessage(error.rule);
    return code === null
      ? { status: 404, error: message }
      : ruleRefusal(message, code);
  }
  // NOTE: The translated sentence says what is accepted; next to it goes what was refused. For a raw
  // RRULE that is the parser's own message, which names the part that is wrong; for the rest, the
  // fragment itself, since the parser's message would repeat the sentence in English.
  if (error instanceof RecurrenceSpecError) {
    const detail =
      error.code === "rrule"
        ? error.message
        : error.input === undefined
          ? undefined
          : `"${error.input}"`;
    const message = recurrenceSpecMessage(error.code);
    return ruleRefusal(
      detail === undefined ? message : `${message} (${detail})`,
      REFUSAL_CODES.recurrenceSpec[error.code],
    );
  }
  return null;
}

function attachmentRuleMessage(rule: AttachmentRule): string {
  switch (rule) {
    case "invalid_type":
      return translate(
        "errors.attachmentInvalidType",
        "contentType must be a media type such as application/pdf",
      );
    case "invalid_sha256":
      return translate(
        "errors.attachmentInvalidSha256",
        "sha256 must be 64 hexadecimal digits",
      );
    case "invalid_base64":
      return translate(
        "errors.attachmentInvalidBase64",
        "contentBase64 is not valid base64",
      );
    case "empty":
      return translate(
        "errors.attachmentEmpty",
        "A file needs at least one byte",
      );
    case "not_uploaded":
      return translate(
        "errors.attachmentNotUploaded",
        "The file has not reached the storage yet: send it to the upload URL first",
      );
    case "mismatch":
      return translate(
        "errors.attachmentMismatch",
        "The stored file does not match what was declared (size, type or hash)",
      );
    case "stale_attempt":
      return translate(
        "errors.attachmentStaleAttempt",
        "This completion took too long and was discarded; complete the upload again",
      );
    case "stale_write":
      return translate(
        "errors.attachmentStaleWrite",
        "This upload took too long to start and was discarded; send the file again",
      );
    case "task_changed":
      return translate(
        "errors.attachmentTaskChanged",
        "The task this file was being sent to was merged into another meanwhile; send the file again on the task it is on now",
      );
    case "no_preview":
      return translate(
        "errors.attachmentNoPreview",
        "This file has no preview of this kind; open it through its content route",
      );
    case "not_text":
      return translate(
        "errors.attachmentNotText",
        "This file is not UTF-8 text, so it has no text preview; download it to open it",
      );
  }
}

function recurrenceRuleMessage(rule: RecurrenceRuleName): string {
  switch (rule) {
    case "spec_or_rrule":
      return translate(
        "errors.recurrenceSpecOrRrule",
        "Send exactly one of spec (a shorthand or a raw RRULE) and rrule (a raw RRULE)",
      );
    case "no_date":
      return translate(
        "errors.recurrenceNoDate",
        "A recurring task needs a date: set dueAt or startAt first",
      );
    case "never_occurs":
      return translate(
        "errors.recurrenceNeverOccurs",
        "This rule has no date ahead: it never occurs, or its series is already over",
      );
    case "mode_conflict":
      return translate(
        "errors.recurrenceModeConflict",
        "The spec ends in ! (counted from the completion), which contradicts mode CALENDAR",
      );
    case "invalid_dtstart":
      return translate(
        "errors.recurrenceInvalidDtstart",
        "dtstart must be a calendar date, YYYY-MM-DD",
      );
    case "timezone_conflict":
      return translate(
        "errors.recurrenceTimezoneConflict",
        "tz and timezone name the same thing: send one, or the same value in both",
      );
    case "no_recurrence":
      return translate(
        "errors.recurrenceNotFound",
        "This task has no recurrence",
      );
  }
}

function recurrenceSpecMessage(code: RecurrenceSpecErrorCode): string {
  switch (code) {
    case "empty":
      return translate("errors.recurrenceSpecEmpty", "The recurrence is empty");
    case "unknown":
      return translate(
        "errors.recurrenceSpecUnknown",
        "Unrecognized recurrence: use daily, weekly, weekly:<day>, monthly, monthly:<DD>, monthly-last, yearly, every:<N>d, every:<N>w or a raw RRULE",
      );
    case "month_day":
      return translate(
        "errors.recurrenceSpecMonthDay",
        "The day of the month must be 1 to 31, or -1 to -31 counted from the end",
      );
    case "weekday":
      return translate(
        "errors.recurrenceSpecWeekday",
        "Unrecognized day of the week: use mo, tu, we, th, fr, sa, su, the English or Portuguese name, or its first three letters (sex, sexta, sexta-feira, fri, friday)",
      );
    case "interval":
      return translate(
        "errors.recurrenceSpecInterval",
        "The interval must be <N>d or <N>w, with N at least 1",
      );
    case "rrule":
      return translate("errors.recurrenceSpecRrule", "Invalid RRULE");
    case "from_completion":
      return translate(
        "errors.recurrenceSpecFromCompletion",
        "Only a plain interval (daily, weekly, monthly, yearly, every:<N>d, every:<N>w) can count from the completion",
      );
  }
}

function taskRuleMessage(rule: TaskRule): string {
  switch (rule) {
    case "agent_needs_project":
      return translate(
        "errors.taskAgentNeedsProject",
        "This caller has no personal project: projectId is required",
      );
    case "foreign_inbox":
      return translate(
        "errors.taskForeignInbox",
        "A task cannot be put in someone else's personal project",
      );
    case "project_merged":
      return translate(
        "errors.taskProjectMerged",
        "A merged project is a redirect and cannot receive tasks",
      );
    case "unknown_status":
      return translate(
        "errors.taskUnknownStatus",
        "statusId must be an existing status",
      );
    case "status_outside_workflow":
      return translate(
        "errors.taskStatusOutsideWorkflow",
        "statusId must be a status of the project's workflow (GET /statuses?projectId=)",
      );
    case "unknown_assignee":
      return translate(
        "errors.taskUnknownAssignee",
        "Every assignee must be an existing, active user",
      );
    case "not_a_member":
      return translate(
        "errors.notAMember",
        "Everyone named must be a member of the organization, or an agent of one",
      );
    case "unknown_label":
      return translate(
        "errors.taskUnknownLabel",
        "Every label must be an existing label",
      );
    case "title_blank":
      return translate("errors.taskTitleBlank", "Title cannot be blank");
    case "invalid_date":
      return translate(
        "errors.taskInvalidDate",
        "startAt and dueAt take an ISO timestamp with an offset, a YYYY-MM-DD date, or one of hoje, amanhã, today, tomorrow",
      );
    case "invalid_timezone":
      return translate(
        "errors.taskInvalidTimezone",
        "timezone must be an IANA timezone, such as America/Sao_Paulo",
      );
    case "all_day_mismatch":
      return translate(
        "errors.taskAllDayMismatch",
        "startAt and dueAt must both be whole days or both exact times",
      );
    case "reorder_duplicate":
      return translate(
        "errors.taskReorderDuplicate",
        "ids cannot list a task twice",
      );
    case "reorder_projects":
      return translate(
        "errors.taskReorderProjects",
        "Every task in ids must belong to the same project",
      );
    case "reopen_not_undoable":
      return translate(
        "errors.taskReopenNotUndoable",
        "This recurring task is open: reopening undoes its last roll, and there is none to undo (no completion yet, or its date changed since the roll)",
      );
    case "merge_self":
      return translate(
        "errors.taskMergeSelf",
        "A task cannot be merged into itself",
      );
  }
}

function taskMergeMessage(rule: TaskMergeRule): string {
  switch (rule) {
    case "merged":
      return translate(
        "errors.taskMerged",
        "This task was merged into another: it cannot be changed, merged again or receive another task",
      );
    case "cycle":
      return translate(
        "errors.taskMergeCycle",
        "This merge would make the task a subtask of itself",
      );
    case "not_merged":
      return translate(
        "errors.taskNotMerged",
        "This task is not merged into another, so there is no merge to undo",
      );
    case "target_merged":
      return translate(
        "errors.taskMergeTargetMerged",
        "The task this one was merged into was merged into another since. Undo that merge first",
      );
    case "undo_conflict":
      return translate(
        "errors.taskUnmergeConflict",
        "A task or link this merge moved changed since (merged, purged or unlinked), so the merge cannot be undone safely. Nothing was changed",
      );
    case "undo_stale":
      return translate(
        "errors.taskUnmergeStale",
        "This task's merge changed since you saw it: it was undone, or merged into another task. Nothing was changed",
      );
    case "uploads_pending":
      return translate(
        "errors.taskMergeUploadsPending",
        "A file is still uploading to this task. Wait for it to finish, then try again",
      );
    case "audience_unconfirmed":
      return translate(
        "errors.taskMergeAudienceUnconfirmed",
        "This merge would show the task's comments and files to people who cannot see it now. Check the merge again and confirm that, then merge",
      );
  }
}

function reviewRuleMessage(rule: ReviewRule): string {
  switch (rule) {
    case "review_self":
      return translate(
        "errors.reviewSelf",
        "A review cannot be requested from yourself or from one of your own agents",
      );
    case "review_unknown_approver":
      return translate(
        "errors.reviewUnknownApprover",
        "The approver must be an existing, active user",
      );
    case "review_not_a_member":
      return translate(
        "errors.notAMember",
        "Everyone named must be a member of the organization, or an agent of one",
      );
    case "review_approver_cannot_see":
      return translate(
        "errors.reviewApproverCannotSee",
        "The approver cannot see this task; share its project with them first",
      );
    case "review_task_closed":
      return translate(
        "errors.reviewTaskClosed",
        "A review can only be requested on an open task",
      );
    case "review_comment_blank":
      return translate(
        "errors.reviewCommentBlank",
        "Asking for changes needs a comment saying what to change",
      );
    case "review_on_approve_invalid":
      return translate(
        "errors.reviewOnApproveInvalid",
        'onApprove is "complete" (approving completes the task) or "return" (approving gives it back to whoever asked)',
      );
  }
}

function reviewConflictMessage(state: ReviewConflictError["state"]): string {
  switch (state) {
    case "already_open":
      return translate(
        "errors.reviewAlreadyOpen",
        "This task already has an open review request; cancel it before asking someone else",
      );
    case "not_open":
      return translate(
        "errors.reviewNotOpen",
        "This task has no open review request",
      );
    case "not_completed":
      return translate(
        "errors.reviewNotCompleted",
        "This occurrence was already completed, so there is nothing to approve",
      );
    case "changed":
      return translate(
        "errors.reviewChanged",
        "This is not the review request this task has now; read the task again before answering",
      );
    case "told_today":
      return translate(
        "errors.reviewToldToday",
        "The approver was already told about this request today; try again tomorrow",
      );
  }
}

function reminderRuleMessage(rule: ReminderRule): string {
  switch (rule) {
    case "reminder_shape":
      return translate(
        "errors.reminderShape",
        "Send either remindAt (an instant with its offset) or relativeTo with relativeSeconds",
      );
    case "reminder_in_past":
      return translate(
        "errors.reminderInPast",
        "remindAt must be in the future",
      );
    case "reminder_offset":
      return translate(
        "errors.reminderOffset",
        "relativeSeconds must be a whole number within a year of the date",
      );
    case "reminder_not_a_member":
      return translate(
        "errors.notAMember",
        "Everyone named must be a member of the organization, or an agent of one",
      );
    case "reminder_recipient":
      return translate(
        "errors.reminderRecipient",
        "The person reminded must be an active person who can see the task",
      );
    case "reminder_limit":
      return translate(
        "errors.reminderLimit",
        "A task can have at most 20 reminders",
      );
  }
}

function statusRuleMessage(rule: StatusRule): string {
  switch (rule) {
    case "duplicate_id":
      return translate(
        "errors.statusDuplicateId",
        "A status cannot appear twice in the list",
      );
    case "duplicate_external_id":
      return translate(
        "errors.statusDuplicateExternalId",
        "Two statuses cannot share the same external id",
      );
    case "no_default":
    case "multiple_defaults":
      return translate(
        "errors.statusOneDefault",
        "Exactly one status must be the default",
      );
    case "default_closed":
      return translate(
        "errors.statusDefaultClosed",
        "The default status cannot be a DONE or CANCELED one",
      );
    case "no_done":
      return translate(
        "errors.statusNoDone",
        "The list needs at least one DONE status",
      );
    case "name_blank":
      return translate(
        "errors.statusNameBlank",
        "A status name cannot be blank",
      );
    case "unknown_status":
      return translate(
        "errors.statusUnknown",
        "Every id in the list must be an existing status",
      );
    case "status_in_use":
      return translate(
        "errors.statusInUse",
        "A status that tasks use cannot be removed",
      );
    case "category_in_use":
      return translate(
        "errors.statusCategoryInUse",
        "A status that tasks use cannot move into or out of DONE",
      );
  }
}

// NOTE: Ids in a body that no row can have (past the signed-bigint ceiling) are answered like ids
// that exist nowhere: the rule the caller broke is named, a path id is a 404.
export function parseRefs(
  raw: readonly string[] | undefined,
  rule: TaskRule,
): bigint[] | undefined {
  if (raw === undefined) return undefined;
  return raw.map((value) => {
    const id = parseId(value);
    if (id === null) throw new TaskRuleError(rule);
    return id;
  });
}

export function parseRef(raw: string, rule: TaskRule): bigint {
  const id = parseId(raw);
  if (id === null) throw new TaskRuleError(rule);
  return id;
}

// NOTE: a task named on the wire is named by its number in the caller's organization (S4b,
// docs/organizations.md section 4.2); a number nobody there has is the same 404 as an id nobody
// has.
export async function taskPathId(orgId: bigint, raw: string): Promise<bigint> {
  const id = await idOfNumber("task", orgId, raw);
  if (id === null) throw new TaskNotFoundError("task");
  return id;
}

// NOTE: the same for a list, in its order and in one query (fazer-ai/projects#1356).
export async function taskPathIds(
  orgId: bigint,
  raws: readonly string[],
): Promise<bigint[]> {
  const numbers = raws.map((raw) => {
    const number = parseId(raw);
    if (number === null) throw new TaskNotFoundError("task");
    return number;
  });
  return idsOfNumbers("task", orgId, numbers);
}

// NOTE: the same for a project, and for a field that names one: `null` only for a value that is
// not a number at all, which each caller answers as it answered an invalid id before.
export function projectRef(orgId: bigint, raw: string): Promise<bigint | null> {
  return idOfNumber("project", orgId, raw);
}

export function taskRef(orgId: bigint, raw: string): Promise<bigint | null> {
  return idOfNumber("task", orgId, raw);
}

// NOTE: What a write returns when its status depends on what it did (a link that already existed
// answers 200 with it, a new one 201). The ledger records this status, so a replay answers the same.
export class Responded<T> {
  constructor(
    readonly status: number,
    readonly body: T,
  ) {}
}

interface WriteContext {
  principal: Principal;
  request: Request;
  headers: Record<string, string | undefined>;
  body: unknown;
  // NOTE: what the route read from the query string, for a write whose effect depends on it
  // (`DELETE /tasks/:id/review?reviewId=`). The ledger hashes it with the body, whatever the body
  // is: left out, the same key with another query would be replayed as if it were the same call
  // (Codex r6 on fazer-ai/projects#262). A write route that reads `query` passes it here, which
  // `tests/api/features/tasks/write-query-fence.test.ts` checks.
  query?: Record<string, unknown>;
  set: Context["set"];
}

// NOTE: what the ledger hashes for a call: the body, and with it every query parameter the route
// read. A route with no query hashes exactly what it always did.
export function ledgerBody(body: unknown, query?: Record<string, unknown>) {
  const read = Object.entries(query ?? {}).filter(
    ([, value]) => value !== undefined,
  );
  return read.length === 0
    ? (body ?? null)
    : { body: body ?? null, query: Object.fromEntries(read.sort()) };
}

// NOTE: The shape every task detail carries: `links` embeds OTHER tasks the request never named,
// discovered only while the response was first serialized. Structural, not a route allowlist, so a
// future route returning the same shape is covered without remembering to add it here.
interface TaskDetailLike {
  links: TaskLinkView[];
  linksCount: number;
}

function hasEmbeddedLinks(node: unknown): node is TaskDetailLike {
  return (
    typeof node === "object" &&
    node !== null &&
    Array.isArray((node as TaskDetailLike).links) &&
    typeof (node as TaskDetailLike).linksCount === "number"
  );
}

// NOTE: A task detail is not always the top-level body: `complete`/`reopen` wrap it as
// `{ task, rolled }` and `reorder` as `{ data: [...] }`. Walking every array and plain object the
// REPLAYED body contains, instead of allowlisting those two field names, is what keeps a future
// wrapper shape covered for free, the same reason `TaskDetailLike` is structural above. Used as a
// fallback for a route that gives `taskWrite` no `reauthorize` of its own (see below).
async function reauthorizeEmbeddedLinks(
  viewer: ProjectViewer,
  node: unknown,
): Promise<void> {
  if (Array.isArray(node)) {
    for (const item of node) await reauthorizeEmbeddedLinks(viewer, item);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  if (hasEmbeddedLinks(node)) {
    const links = await reauthorizeReplayedLinks(viewer, node.links);
    node.links = links;
    node.linksCount = links.length;
  }
  for (const value of Object.values(node)) {
    await reauthorizeEmbeddedLinks(viewer, value);
  }
}

// NOTE: Every write goes through the idempotency ledger and runs the service in the ledger's
// transaction, so the mutation, its activities and the recorded response commit together. The
// service hands back what changed; it is published only after that commit and only for a request
// that actually ran (a replay changed nothing). A refusal throws, which rolls everything back and
// releases the key.
//
// `prepare` runs on EVERY call, a replay included, before the ledger is even consulted: it parses
// the ids the request names and reauthorizes them for the credential asking NOW (see
// `authorizeTasks`). `run` builds the response the ledger records and only runs on a fresh
// execution, with what `prepare` produced.
//
// `reauthorize`, when given, runs on a SUCCESSFUL result only (fresh or replayed alike) and gets
// to replace the body before it reaches the client. It exists for the same reason as its namesake
// in the projects controller: a cached `TaskDetail` embeds `project: { id, title, kind }`, computed for
// the credential that ran the original request, and a task moved to a different project between
// then and a replay leaves that field naming a project the credential replaying it may never have
// been authorized to see, even though `authorizeTasks` above already passed on the task's OWN
// current visibility. Recomputing the body from the current viewer is the only way to keep that
// embedded field honest on a replay, not just the top-level id `prepare` already checked.
export async function taskWrite<T, P>(
  ctx: WriteContext,
  status: number,
  prepare: () => Promise<P> | P,
  run: (
    tx: TransactionClient,
    prepared: P,
    changes: TaskChange[],
  ) => Promise<T | Responded<T>>,
  reauthorize?: (prepared: P, body: T) => Promise<T>,
  // NOTE: Work that needs network I/O (a bucket copy): it runs once the Idempotency-Key is reserved
  // and before the transaction opens, so a key the ledger refuses or replays costs none of it
  // (fazer-ai/projects#210, Codex r9 on #234). See `withIdempotency`.
  outside?: (prepared: P) => Promise<void>,
) {
  const changes: TaskChange[] = [];
  // NOTE: the ledger runs the work only for a key it holds no answer for, so a refusal thrown in there
  // proves the key saved nothing. One thrown after it (the reread) comes from a committed write.
  let running = false;
  try {
    const prepared = await prepare();
    const result = await withRequestIdempotency({
      principalUserId: ctx.principal.user.id,
      orgId: ctx.principal.orgId,
      actorKeyId: ctx.principal.keyId,
      actorOAuthClientId: ctx.principal.oauthClientId ?? null,
      method: ctx.request.method,
      path: new URL(ctx.request.url).pathname,
      idempotencyKey: ctx.headers["idempotency-key"] ?? null,
      body: ledgerBody(ctx.body, ctx.query),
      translate,
      outside: outside ? () => outside(prepared) : undefined,
      run: async (tx) => {
        running = true;
        changes.length = 0;
        const result = await run(tx, prepared, changes);
        return result instanceof Responded
          ? { status: result.status, body: result.body }
          : { status, body: result };
      },
    });
    running = false;
    ctx.set.status = result.status;
    if (result.replayed) {
      ctx.set.headers["idempotent-replayed"] = "true";
    } else if (result.status < 300) {
      // NOTE: Published BEFORE `reauthorize` runs below, not after: the mutation and its
      // idempotency record already committed by this point, and `reauthorize` can throw (the
      // task it re-fetches may no longer be visible, or the query can fail outright). A refusal
      // from `reauthorize` should still cost the caller a 404, but it must never cost every OTHER
      // subscriber the notification of a change that genuinely happened and cannot be retried
      // (a replay of the same key would answer from the ledger and skip this branch entirely).
      for (const change of changes) publishTaskChange(change);
    }
    // NOTE: `result.body` is `T | { error: string }`, but `run` above only ever returns `T |
    // Responded<T>` (a refusal throws instead), so a successful status guarantees the narrower
    // type; the cast is that guarantee, not an assumption. `result.status < 300`, not `=== status`:
    // `run` can answer with `Responded` at a DIFFERENT success status than the one passed in (200
    // for an existing link where `status` is 201 for a new one), and a route's `reauthorize` has to
    // run either way.
    const body =
      result.status < 300 && reauthorize
        ? await presentCommitted({
            replayed: result.replayed,
            reread: () => reauthorize(prepared, result.body as T),
          })
        : result.body;
    if (result.replayed && !reauthorize) {
      // NOTE: `reauthorize` above already rebuilds the WHOLE body from the current viewer when a
      // route provides it, `links` included, so this is a fallback for a route that does not: a
      // recorded task detail also embeds OTHER tasks (`links`) that were never named in this
      // request, and a replay to a narrower key of the same person hands back a private partner's
      // title, id and project id straight from the cached body, wrapped or not, unless something
      // reauthorizes them for the credential asking now (see `reauthorizeEmbeddedLinks`).
      await reauthorizeEmbeddedLinks(viewerOf(ctx.principal), body);
    }
    hideUnreadableAgentSessions(viewerOf(ctx.principal), body);
    return body;
  } catch (error) {
    const refusal = tasksRefusal(error);
    if (!refusal) throw error;
    ctx.set.status = refusal.status;
    if (running && refusal.status === 422 && ctx.headers["idempotency-key"])
      ctx.set.headers[KEY_UNUSED_HEADER] = "true";
    // NOTE: typed as the plain error body every route declares; a route that documents its extra
    // fields (the nudge's 409) declares them in its own `response`.
    return { ...refusal.extra, error: refusal.error } as { error: string };
  }
}

function workflowRuleMessage(rule: WorkflowRule): string {
  switch (rule) {
    case "name_blank":
      return translate(
        "errors.workflowNameBlank",
        "A workflow name cannot be blank",
      );
    case "workflow_in_use":
      return translate(
        "errors.workflowInUse",
        "A workflow that projects use cannot be deleted",
      );
    case "default_workflow":
      return translate(
        "errors.workflowDefault",
        "The default workflow cannot be deleted",
      );
  }
}
