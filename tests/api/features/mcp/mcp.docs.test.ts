import { describe, expect, test } from "bun:test";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");

// NOTE: The tool surface issue #10 fixes, in its order, which is also the order `tools/list` gives. A
// registered tool outside this list is a typo or an unplanned tool; a tool in it missing from
// docs/mcp.md is a doc that went stale.
const ISSUE_TOOLS = [
  "whoami",
  "people_search",
  // NOTE: fazer-ai/projects#649: the organization the credential acts in and its members.
  "organization_get",
  "organization_members_list",
  // NOTE: fazer-ai/projects#1345: the organization's rules for agents.
  "organization_agent_instructions_get",
  "organization_agent_instructions_set",
  // NOTE: fazer-ai/projects#885: the organization's scheduled deletion.
  "organization_deletion_get",
  "organization_deletion_cancel",
  "profile_update",
  "owner_profile_update",
  // NOTE: fazer-ai/projects#942: the scheduled deletion of the owner's own account.
  "account_deletion_get",
  "account_deletion_cancel",
  "projects_tree",
  "project_get",
  "project_audience",
  "project_create",
  "project_update",
  "project_move",
  "project_archive",
  "project_unarchive",
  "project_merge",
  "project_delete",
  "tasks_search",
  "task_get",
  "task_activity",
  "task_create",
  "task_update",
  // NOTE: fazer-ai/projects#454: a box of a task list.
  "task_checklist_toggle",
  "task_complete",
  "task_reopen",
  "task_move",
  // NOTE: fazer-ai/projects#1241: merging a duplicate task, and its undo.
  "task_merge",
  "task_unmerge",
  "task_delete",
  // NOTE: fazer-ai/projects#387: the trash.
  "tasks_trash",
  "task_restore",
  "task_purge",
  "task_comment",
  // NOTE: fazer-ai/projects#265: reading, editing and deleting comments.
  "task_comments",
  // NOTE: fazer-ai/projects#495: a project's thread.
  "project_comment",
  "project_comments",
  // NOTE: fazer-ai/projects#458: a thread's replies.
  "comment_replies",
  "comment_update",
  "comment_checklist_toggle",
  "comment_delete",
  // NOTE: fazer-ai/projects#407: reactions on a comment.
  "comment_react",
  "task_link",
  "task_unlink",
  // NOTE: Subscriptions over MCP, which used to be REST only (route-coverage.ts).
  "task_subscribers",
  "task_subscribe",
  "project_subscribers",
  "project_subscribe",
  // NOTE: fazer-ai/projects#210: attachments, upload included; the limits since #594.
  "attachment_limits",
  "task_attachments_list",
  "attachment_upload_begin",
  "attachment_upload_complete",
  "attachment_upload",
  "attachment_url",
  "attachment_delete",
  "attachment_restore",
  "task_recurrence_set",
  "task_recurrence_remove",
  "task_recurrence_preview",
  "task_completions",
  // NOTE: fazer-ai/projects#88: reminders, the Inbox.
  "task_reminder_add",
  "task_reminders_list",
  "task_reminder_remove",
  // NOTE: fazer-ai/projects#738: a reminder changed in place.
  "task_reminder_update",
  // NOTE: fazer-ai/projects#1033: agent sessions on a task.
  "agent_session_touch",
  "agent_session_context",
  "agent_session_news",
  "agent_session_link",
  "task_agent_sessions",
  "agent_session_remove",
  // NOTE: fazer-ai/projects#1034: setting a client up to record sessions.
  "agent_setup",
  // NOTE: fazer-ai/projects#259: review requests.
  "task_review_request",
  "task_review_approve",
  "task_review_request_changes",
  "task_review_cancel",
  "task_review_nudge",
  // NOTE: fazer-ai/projects#84: My tasks.
  "views_mine",
  "views_today",
  "views_upcoming",
  "views_counts",
  "views_reviews",
  // NOTE: Saved views over MCP, which used to be REST only (route-coverage.ts).
  "saved_views_list",
  "saved_view_tasks",
  "saved_view_create",
  "saved_view_update",
  "saved_view_delete",
  // NOTE: fazer-ai/projects#684.
  "webhooks_list",
  "webhook_create",
  "webhook_update",
  "webhook_secret_replace",
  "webhook_delete",
  "webhook_test",
  "webhook_deliveries",
  "webhook_redeliver",
  // NOTE: fazer-ai/projects#248: a person's page.
  "person_tasks",
  "people_today",
  "labels_list",
  // NOTE: Managing the labels over MCP, which used to be REST only (route-coverage.ts).
  "label_create",
  "label_update",
  "label_delete",
  // NOTE: workflows, the statuses of a project.
  "workflows_list",
  "workflow_create",
  "workflow_update",
  "project_set_workflow",
  "workflow_delete",
  "notifications_list",
  "notifications_read",
  "notifications_unread",
  "notifications_archive",
  "notification_preferences_get",
  "notification_preferences_update",
  // NOTE: fazer-ai/projects#697.
  "organization_usage",
  // NOTE: fazer-ai/projects#677: the exports.
  "export_start",
  "exports_list",
  "export_get",
  "personal_export_request_get",
  "personal_export_request_send",
  "import_get",
  "import_list",
  "import_start",
  "import_upload_begin",
  "import_upload_complete",
  "import_mapping_set",
  "import_apply",
  "import_undo_preview",
  "import_undo",
  // NOTE: fazer-ai/projects#654: listed only while BUG_REPORTS_ENABLED is on; the operator's ones only
  // for an admin key of the operator's agent.
  "bug_report_list_mine",
  "bug_report_get",
  "bug_report_create",
  "bug_report_reply",
  "bug_report_delete",
  "bug_report_admin_list",
  "bug_report_admin_get",
  "bug_report_admin_reply",
  "bug_report_admin_update",
  "bug_report_destination_list",
  "bug_report_destination_create",
  "bug_report_destination_update",
  "bug_report_destination_delete",
  "bug_report_destination_test",
  "bug_report_tracker_info",
  "bug_report_issue_create",
  "changes_since",
  // NOTE: fazer-ai/projects#80: the admin-only capability, listed only for a key with `admin`.
  "admin_agents_list",
  // NOTE: fazer-ai/projects#887: the instance operator's, listed only for an admin key of the operator's
  // agent.
  "operator_organizations_list",
  "operator_organization_suspend",
  "operator_organization_reactivate",
  "operator_pending_accounts_list",
  "operator_pending_account_verify",
  "operator_pending_account_reject",
  "operator_user_organization_limit_set",
];

const doc = await Bun.file("docs/mcp.md").text();
// NOTE: The table of the "Tools" section only; the error-code table above it has the same shape.
const toolsTable = doc.slice(
  doc.indexOf("\n## Tools\n"),
  doc.indexOf("\n### Conventions\n"),
);
const rows = [...toolsTable.matchAll(/^\| `([a-z_]+)` \| ([^|]+?) \|/gm)].map(
  ([, name, scope]) => ({ name: name as string, scope: scope as string }),
);

describe("docs/mcp.md", () => {
  test("lists every tool of the issue exactly once, in the issue's order", () => {
    expect(rows.map((row) => row.name)).toEqual(ISSUE_TOOLS);
  });

  test("the server registers exactly the tools of the issue, in the issue's order", () => {
    expect(MCP_TOOLS.map((tool) => tool.name)).toEqual(ISSUE_TOOLS);
  });

  test("says for each tool the scope it needs and whether it demands confirm, as the definition enforces", () => {
    for (const tool of MCP_TOOLS) {
      const scope = rows.find((row) => row.name === tool.name)?.scope ?? "";
      const base =
        typeof tool.scope === "string"
          ? tool.scope
          : tool.mode === "read"
            ? "read"
            : "write";
      expect(`${tool.name}: ${scope.split(",")[0]}`).toBe(
        `${tool.name}: ${base}`,
      );
      expect(`${tool.name}: ${scope.includes("confirm")}`).toBe(
        `${tool.name}: ${tool.requiresConfirm !== undefined}`,
      );
    }
  });

  test("gives every tool an example", () => {
    for (const tool of MCP_TOOLS) {
      expect(`${tool.name}: ${doc.includes(`### \`${tool.name}\``)}`).toBe(
        `${tool.name}: true`,
      );
    }
  });
});
