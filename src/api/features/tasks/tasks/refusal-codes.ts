import type { AttachmentRule } from "@/api/features/attachments/attachments.model";
import type { PhotoRule } from "@/api/features/core/principals/photos.service";
import type { LinkRule } from "@/api/features/tasks/links/links.rules";
import type { ProjectRule } from "@/api/features/tasks/projects/projects.service";
import type { RecurrenceRuleName } from "@/api/features/tasks/recurrence/recurrence.rules";
import type { ReminderRule } from "@/api/features/tasks/reminders/reminders.service";
import type { ReviewRule } from "@/api/features/tasks/reviews/reviews.rules";
import type { StatusRule } from "@/api/features/tasks/statuses/statuses.service";
import type { IdSetConflictError } from "@/api/features/tasks/tasks/tasks.rules";
import type { TaskRule } from "@/api/features/tasks/tasks/tasks.service";
import type {
  SavedViewOperandError,
  SavedViewRuleError,
} from "@/api/features/tasks/views/saved-views.service";
import type { WorkflowRule } from "@/api/features/tasks/workflows/workflows.service";
import type { RecurrenceSpecErrorCode } from "@/shared/recurrence/shorthand";

// NOTE: fazer-ai/projects#727 (docs/api.md, "Refusal codes"). The `code` a 422 of the task family,
// a project or a saved view answers beside its sentence, and MCP in `reason`: a contract, so a value here never changes once
// released. Each table is keyed by its rule's type, so a new rule does not compile without a code. The
// rule names repeat between families (`empty`, `name_blank`), and one route can answer two of them,
// which is why the codes carry their family and `tests/api/features/tasks/refusal-codes.test.ts` fails
// on a repeated one.
const TASK: Record<TaskRule, string> = {
  agent_needs_project: "agent_needs_project",
  foreign_inbox: "foreign_inbox",
  project_merged: "project_merged",
  unknown_status: "unknown_status",
  status_outside_workflow: "status_outside_workflow",
  unknown_assignee: "unknown_assignee",
  not_a_member: "not_a_member",
  unknown_label: "unknown_label",
  title_blank: "title_blank",
  invalid_date: "invalid_date",
  invalid_timezone: "invalid_timezone",
  all_day_mismatch: "all_day_mismatch",
  reorder_duplicate: "reorder_duplicate",
  reorder_projects: "reorder_projects",
  reopen_not_undoable: "reopen_not_undoable",
  merge_self: "merge_self",
};

const ID_SET: Record<IdSetConflictError["set"], string> = {
  labels: "labels_conflict",
  assignees: "assignees_conflict",
};

const LINK: Record<LinkRule, string> = {
  self_link: "link_self",
  cycle: "link_cycle",
};

const TEXT = {
  labelTitleBlank: "label_title_blank",
  commentBlank: "comment_blank",
  commentReactionEmoji: "comment_reaction_emoji",
} as const;

const REVIEW: Record<ReviewRule, string> = {
  review_self: "review_self",
  review_unknown_approver: "review_unknown_approver",
  review_not_a_member: "review_not_a_member",
  review_approver_cannot_see: "review_approver_cannot_see",
  review_task_closed: "review_task_closed",
  review_comment_blank: "review_comment_blank",
  review_on_approve_invalid: "review_on_approve_invalid",
};

const REMINDER: Record<ReminderRule, string> = {
  reminder_shape: "reminder_shape",
  reminder_in_past: "reminder_in_past",
  reminder_offset: "reminder_offset",
  reminder_not_a_member: "reminder_not_a_member",
  reminder_recipient: "reminder_recipient",
  reminder_limit: "reminder_limit",
};

const STATUS: Record<StatusRule, string> = {
  duplicate_id: "status_duplicate_id",
  duplicate_external_id: "status_duplicate_external_id",
  no_default: "status_no_default",
  multiple_defaults: "status_multiple_defaults",
  default_closed: "status_default_closed",
  no_done: "status_no_done",
  name_blank: "status_name_blank",
  unknown_status: "status_unknown",
  status_in_use: "status_in_use",
  category_in_use: "status_category_in_use",
};

const WORKFLOW: Record<WorkflowRule, string> = {
  name_blank: "workflow_name_blank",
  workflow_in_use: "workflow_in_use",
  default_workflow: "workflow_default",
};

// NOTE: `null` is a rule answered with a status other than 422, which has no code here: a 409 without
// one means something to the offline queue (fazer-ai/projects#1512).
const ATTACHMENT: Record<AttachmentRule, string | null> = {
  invalid_type: "attachment_invalid_type",
  invalid_sha256: "attachment_invalid_sha256",
  invalid_base64: "attachment_invalid_base64",
  empty: "attachment_empty",
  not_uploaded: "attachment_not_uploaded",
  mismatch: "attachment_mismatch",
  stale_attempt: null,
  stale_write: null,
  task_changed: null,
  no_preview: "attachment_no_preview",
  not_text: "attachment_not_text",
};

const RECURRENCE: Record<RecurrenceRuleName, string | null> = {
  spec_or_rrule: "recurrence_spec_or_rrule",
  no_date: "recurrence_no_date",
  never_occurs: "recurrence_never_occurs",
  mode_conflict: "recurrence_mode_conflict",
  invalid_dtstart: "recurrence_invalid_dtstart",
  timezone_conflict: "recurrence_timezone_conflict",
  no_recurrence: null,
};

const RECURRENCE_SPEC: Record<RecurrenceSpecErrorCode, string> = {
  empty: "recurrence_spec_empty",
  unknown: "recurrence_spec_unknown",
  month_day: "recurrence_spec_month_day",
  weekday: "recurrence_spec_weekday",
  interval: "recurrence_spec_interval",
  rrule: "recurrence_spec_rrule",
  from_completion: "recurrence_spec_from_completion",
};

// NOTE: fazer-ai/projects#1653. A task's `project_merged` is about the project it was sent to, so the rule
// of the project itself has a name of its own.
const PROJECT: Record<ProjectRule, string> = {
  cycle: "project_cycle",
  tree_too_deep: "project_tree_too_deep",
  inbox_locked: "project_inbox_locked",
  into_inbox: "project_into_inbox",
  merge_self: "project_merge_self",
  merged: "project_already_merged",
  has_children: "project_has_children",
  not_empty: "project_not_empty",
  before_not_sibling: "project_before_not_sibling",
  unknown_member: "project_unknown_member",
  not_a_member: "project_not_a_member",
  title_blank: "project_title_blank",
  access_at_root: "project_access_at_root",
  access_public_below_private: "project_access_public_below_private",
  access_conflict: "project_access_conflict",
  icon_emoji: "project_icon_emoji",
  icon_image_alone: "project_icon_image_alone",
};

const PROJECT_SET = { membersConflict: "project_members_conflict" } as const;

// NOTE: a photo too large is a 413, which says enough.
const PROJECT_ICON: Record<PhotoRule, string | null> = {
  photo_type: "photo_type",
  photo_too_large: null,
  photo_pixels: "photo_pixels",
};

const VIEW: Record<SavedViewRuleError["rule"], string> = {
  name_blank: "view_name_blank",
  slug_invalid: "view_slug_invalid",
};

const VIEW_OPERAND: Record<SavedViewOperandError["field"], string> = {
  label: "view_unknown_label",
  status: "view_unknown_status",
};

const VIEW_STATE = { incomplete: "view_incomplete" } as const;

export const REFUSAL_CODES = {
  task: TASK,
  idSet: ID_SET,
  link: LINK,
  text: TEXT,
  review: REVIEW,
  reminder: REMINDER,
  status: STATUS,
  workflow: WORKFLOW,
  attachment: ATTACHMENT,
  recurrence: RECURRENCE,
  recurrenceSpec: RECURRENCE_SPEC,
  project: PROJECT,
  projectSet: PROJECT_SET,
  projectIcon: PROJECT_ICON,
  view: VIEW,
  viewOperand: VIEW_OPERAND,
  viewState: VIEW_STATE,
};

export const ANSWERED_CODES: readonly string[] = Object.values(
  REFUSAL_CODES,
).flatMap((codes) =>
  Object.values(codes).filter((code): code is string => code !== null),
);
