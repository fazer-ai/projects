import { Type } from "@sinclair/typebox";
import { defineTool } from "@/api/features/mcp/tools/define";
import { organizationUsage } from "@/api/features/usage/usage.service";

// NOTE: fazer-ai/projects#697 and #804 (docs/saas.md, section 4.5). The organization's usage against its
// limits, the same answer as `GET /api/v1/organization/usage`: an agent that meets the request
// budget can read how much of it the organization spends each day.
const ORGANIZATION_USAGE = defineTool({
  name: "organization_usage",
  description:
    "This organization against its limits: seats (`occupied`, the owners, admins and members; `reserved`, the open invites for those roles; `allowed` null is no limit), file storage in bytes (`allowedBytes` null is no ceiling), the live agents of the member who owns the most against what one person may own, and the API requests of the last 30 days (UTC) against the per-minute request budget, which is one per PERSON: every agent of your owner shares it (`requests.perMinutePerPerson`, null for no budget). `requests.days` is your owner's own use with how many the budget refused; `requests.people` lists every person's use when your owner is an owner or admin of the organization (null otherwise). Over the budget a call answers `request_budget_exceeded` with `retryAfterSeconds`: wait that long, and read changes with `changes_since` instead of polling lists.",
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => organizationUsage(principal),
});

export const USAGE_TOOLS = [ORGANIZATION_USAGE];
