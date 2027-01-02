import {
  personRefusal,
  profileRefusal,
} from "@/api/features/core/principals/principals.http";
import { deletionRefusal } from "@/api/features/deletion/deletion.controller";
import { ACCOUNT_TOOLS } from "@/api/features/mcp/tools/account";
import { AGENT_SESSION_TOOLS } from "@/api/features/mcp/tools/agent-sessions";
import { ATTACHMENT_TOOLS } from "@/api/features/mcp/tools/attachments";
import {
  BUG_REPORT_TOOLS,
  bugReportRefusal,
} from "@/api/features/mcp/tools/bug-reports";
import { COLLABORATION_TOOLS } from "@/api/features/mcp/tools/collaboration";
import {
  FEED_AND_KEY_TOOLS,
  IDENTITY_TOOLS,
} from "@/api/features/mcp/tools/core";
import type { McpRefusal, McpTool } from "@/api/features/mcp/tools/define";
import { EXPORT_TOOLS } from "@/api/features/mcp/tools/exports";
import { IMPORT_TOOLS } from "@/api/features/mcp/tools/imports";
import {
  NOTIFICATION_TOOLS,
  REMINDER_TOOLS,
} from "@/api/features/mcp/tools/notifications";
import { OPERATOR_TOOLS } from "@/api/features/mcp/tools/operator";
import { ORGANIZATION_TOOLS } from "@/api/features/mcp/tools/organizations";
import { PROFILE_TOOLS } from "@/api/features/mcp/tools/profile";
import { PROJECT_TOOLS } from "@/api/features/mcp/tools/projects";
import { RECURRENCE_TOOLS } from "@/api/features/mcp/tools/recurrence";
import { REVIEW_TOOLS } from "@/api/features/mcp/tools/reviews";
import { SAVED_VIEW_TOOLS } from "@/api/features/mcp/tools/saved-views";
import { LABEL_TOOLS, TASK_TOOLS } from "@/api/features/mcp/tools/tasks";
import { USAGE_TOOLS } from "@/api/features/mcp/tools/usage";
import {
  PERSON_TOOLS,
  SEARCH_TOOLS,
  VIEW_TOOLS,
} from "@/api/features/mcp/tools/views";
import { WEBHOOK_TOOLS } from "@/api/features/mcp/tools/webhooks";
import { WORKFLOW_TOOLS } from "@/api/features/mcp/tools/workflows";
import { agentInstructionsRefusal } from "@/api/features/organizations/agent-instructions.service";
import { exportRefusal } from "@/api/features/portability/exports.controller";
import { importRefusal } from "@/api/features/portability/imports.controller";
import { projectError } from "@/api/features/tasks/projects/projects.controller";
import { tasksRefusal } from "@/api/features/tasks/tasks/tasks.http";
import { savedViewRefusal } from "@/api/features/tasks/views/saved-views.controller";
import { searchRefusal } from "@/api/features/tasks/views/views.http";
import { webhookRefusal } from "@/api/features/webhooks/webhooks.controller";
import { pageSizeRefusal } from "@/api/lib/error-handler";

// NOTE: Every tool the server offers, in the order a client lists them, which is the order of issue
// #10 (a test holds `docs/mcp.md` to it). A domain adds its tools in a file of its own under
// `tools/` and spreads it here; the transport and the runner never change.
export const MCP_TOOLS: readonly McpTool[] = [
  ...IDENTITY_TOOLS,
  ...ORGANIZATION_TOOLS,
  ...PROFILE_TOOLS,
  ...ACCOUNT_TOOLS,
  ...PROJECT_TOOLS,
  ...SEARCH_TOOLS,
  ...TASK_TOOLS,
  ...COLLABORATION_TOOLS,
  ...ATTACHMENT_TOOLS,
  ...RECURRENCE_TOOLS,
  ...REMINDER_TOOLS,
  ...AGENT_SESSION_TOOLS,
  ...REVIEW_TOOLS,
  ...VIEW_TOOLS,
  ...SAVED_VIEW_TOOLS,
  ...WEBHOOK_TOOLS,
  ...PERSON_TOOLS,
  ...LABEL_TOOLS,
  ...WORKFLOW_TOOLS,
  ...NOTIFICATION_TOOLS,
  ...USAGE_TOOLS,
  ...EXPORT_TOOLS,
  ...IMPORT_TOOLS,
  ...BUG_REPORT_TOOLS,
  ...FEED_AND_KEY_TOOLS,
  ...OPERATOR_TOOLS,
];

// NOTE: How each domain reads its own errors, the same functions its REST routes answer with, so a
// refusal carries the same sentence through both transports. Tried in order; the first that
// recognizes the error wins.
export const MCP_REFUSALS: readonly McpRefusal[] = [
  pageSizeRefusal,
  bugReportRefusal,
  exportRefusal,
  importRefusal,
  deletionRefusal,
  agentInstructionsRefusal,
  personRefusal,
  profileRefusal,
  tasksRefusal,
  projectError,
  (error) => {
    const refusal = searchRefusal(error);
    return refusal && { status: refusal.status, error: refusal.body.error };
  },
  (error) => {
    const refusal = savedViewRefusal(error) ?? webhookRefusal(error);
    if (!refusal) return null;
    const { error: message, code } = refusal.body;
    return {
      status: refusal.status,
      error: message,
      ...(code !== undefined && { extra: { code } }),
    };
  },
];
