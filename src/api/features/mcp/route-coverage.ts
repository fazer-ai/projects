// NOTE: Which HTTP route has an MCP tool, and why the others do not. Every route the app mounts under
// `/api/` is a key here, as `"METHOD /path"` exactly as Elysia lists it (`app.routes`), and its value
// is one of two answers: `tool`, the tool that does what the route does (a tool may answer several
// routes, and a route answered by part of a tool still names it), or `none`, with the reason the route
// does not belong on MCP. There is no "not yet": a route that should have a tool gets it in the same
// change (fullstack#701). `tests/api/features/mcp/route-coverage.test.ts` fails when a route has no
// entry, when an entry outlives its route, when a `tool` names a tool the registry does not have, and
// when a reason only puts the tool off, so a new route answers the question in its own PR. The shape is the one fazer-ai/agents keeps in
// `src/modules/mcp/route-coverage.ts`.
export type RouteCoverage = { tool: string } | { none: string };

const AUTH =
  "signing a person in to the web app, or managing how they sign in (password, Google, two-step verification, passkeys); an agent has no session";
const OAUTH =
  "a step of the OAuth flow that hands out MCP credentials, driven by the client and the consent screen";
const TRANSPORT =
  "the MCP transport itself, or the protocol around it, not an operation on the data";
const SESSION =
  "agents, keys and connections are managed by a person in a web session (fazer-ai/projects#80); a key manages none of them";
const ORGANIZATION_SESSION =
  "an organization is created, and its name, address, roles and members are changed, by a person in a web session (docs/organizations.md, section 8.2); a key that could promote or remove members would be a takeover";
const INVITES =
  "an organization's invites are sent, listed and revoked by an owner or admin in a web session, and accepted by the person signed in on the invite's page (docs/organizations.md, section 8.3); a key that could invite would add members, and an agent is never the one invited";
const SWITCHER =
  "the web app's organization switcher and where an address with no slug lands; a credential acts in its own organization";
const OVERSIGHT =
  "the Admin page's oversight of the instance; over MCP admin is the read-only admin_agents_list (docs/mcp.md)";
const BINARY =
  "a binary body or answer (an image); the MCP transport carries JSON";
const VIEWER =
  "the task panel's viewer; an agent downloads the file from attachment_url";
const BROWSER_PUSH =
  "a browser subscribing its own service worker to Web Push (fazer-ai/projects#705), from the web session; an agent has no browser to receive a push in";
const ACCOUNT_NOTICE =
  "the web app's notice of a scheduled account deletion, reachable with no organization; an agent reads and cancels with account_deletion_get and account_deletion_cancel";
const DELETION_SCHEDULE =
  "a deletion is scheduled by the person in the app, who proves who they are (fazer-ai/projects#1615); an agent gets the page's address from organization_deletion_get and account_deletion_get";
const PICKER =
  "feeds a picker or a chip of the web editor; the tool that consumes the choice takes it as text";
// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). The person's own GitHub or Forgejo account and the
// file read with it: an agent gets only the link, by decision, and these routes refuse its key.
const FORGE_FILES =
  "a person's own forge account and the file read with it, from the web session only: an agent receives only the link (docs/forge-files.md)";
const WEBHOOK_SECRET =
  "a webhook's secret, which a model has no use for and would leave in the conversation; the person copies it in Settings (docs/webhooks.md)";
const INFRA =
  "infrastructure of the web app (health check, translations, realtime socket)";

export const ROUTE_COVERAGE: Record<string, RouteCoverage> = {
  "GET /api/health/": { none: INFRA },
  "GET /api/health/ready": { none: INFRA },
  "GET /api/i18n/locales": { none: INFRA },
  "GET /api/about/dependencies": {
    none: "the licence notices shown on the About page, for a person reading the app's credits",
  },
  "GET /api/updates/": {
    none: "the operator's notice that a newer server version is out, read by the web app's banner; updating the server is not an operation on the data",
  },
  "WS /api/realtime/echo": { none: INFRA },

  "POST /api/auth/google": { none: AUTH },
  "POST /api/auth/google/code": { none: AUTH },
  "POST /api/auth/logout": { none: AUTH },
  "POST /api/auth/login": { none: AUTH },
  "POST /api/auth/setup": { none: AUTH },
  "POST /api/auth/code": { none: AUTH },
  "POST /api/auth/code/verify": { none: AUTH },
  "POST /api/auth/signup/start": { none: AUTH },
  "POST /api/auth/signup": { none: AUTH },
  "POST /api/auth/password/forgot": { none: AUTH },
  "POST /api/auth/password/verify": { none: AUTH },
  "POST /api/auth/password/reset": { none: AUTH },
  "GET /api/auth/me": { none: AUTH },
  "GET /api/forges/": { none: FORGE_FILES },
  "GET /api/forges/file": { none: FORGE_FILES },
  "GET /api/forges/:forge/connect": { none: FORGE_FILES },
  "GET /api/forges/:forge/callback": { none: FORGE_FILES },
  "DELETE /api/forges/:forge": { none: FORGE_FILES },
  "PATCH /api/auth/me": { none: AUTH },
  "POST /api/auth/login/2fa": { none: AUTH },
  "GET /api/auth/2fa": { none: AUTH },
  "POST /api/auth/2fa/enroll": { none: AUTH },
  "POST /api/auth/2fa/enroll/confirm": { none: AUTH },
  "POST /api/auth/2fa/disable": { none: AUTH },
  "POST /api/auth/2fa/recovery-codes": { none: AUTH },
  "POST /api/auth/passkeys/login/options": { none: AUTH },
  "POST /api/auth/passkeys/login": { none: AUTH },
  "GET /api/auth/passkeys": { none: AUTH },
  "GET /api/auth/identity-proof": { none: AUTH },
  "POST /api/auth/passkeys/register/options": { none: AUTH },
  "POST /api/auth/passkeys/register": { none: AUTH },
  "GET /api/auth/passkeys/offer": { none: AUTH },
  "POST /api/auth/passkeys/offer/dismiss": { none: AUTH },
  "PATCH /api/auth/passkeys/:id": { none: AUTH },
  "DELETE /api/auth/passkeys/:id": { none: AUTH },

  "GET /api/mcp": { none: TRANSPORT },
  "POST /api/mcp": { none: TRANSPORT },
  "DELETE /api/mcp": { none: TRANSPORT },
  "GET /api/mcp/oauth/authorize": { none: OAUTH },
  "GET /api/mcp/oauth/consent/:req": { none: OAUTH },
  "POST /api/mcp/oauth/consent/:req": { none: OAUTH },
  "POST /api/mcp/oauth/consent/:req/organization": { none: OAUTH },
  "POST /api/mcp/oauth/register": { none: OAUTH },
  "POST /api/mcp/oauth/token": { none: OAUTH },
  "GET /api/mcp/me/info": { none: OAUTH },
  "GET /api/mcp/me/connections": { none: SESSION },
  "DELETE /api/mcp/me/connections/:agentId/:clientId": { none: SESSION },
  "GET /api/mcp/admin/clients": { none: OVERSIGHT },
  "POST /api/mcp/admin/clients": { none: OVERSIGHT },
  "PATCH /api/mcp/admin/clients/:clientId": { none: OVERSIGHT },
  "DELETE /api/mcp/admin/clients/:clientId": { none: OVERSIGHT },
  "GET /api/mcp/admin/tokens": { none: OVERSIGHT },
  "DELETE /api/mcp/admin/tokens/:id": { none: OVERSIGHT },

  "GET /api/admin/limits": { none: OVERSIGHT },
  "GET /api/admin/organizations": { tool: "operator_organizations_list" },
  "POST /api/admin/organizations/:id/suspension": {
    tool: "operator_organization_suspend",
  },
  "DELETE /api/admin/organizations/:id/suspension": {
    tool: "operator_organization_reactivate",
  },
  "POST /api/v1/bug-reports/": { tool: "bug_report_create" },
  "GET /api/v1/bug-reports/": { tool: "bug_report_list_mine" },
  "GET /api/v1/bug-reports/:id": { tool: "bug_report_get" },
  "GET /api/v1/bug-reports/summary": {
    none: "the yes/no behind the dot on the person's menu; bug_report_list_mine answers each report's activity.updated, which is the same fact per report",
  },
  "DELETE /api/v1/bug-reports/:id": { tool: "bug_report_delete" },
  "POST /api/v1/bug-reports/:id/messages": { tool: "bug_report_reply" },
  "POST /api/v1/bug-reports/:id/read": {
    none: "clears the new-reply marker a person sees in the app when they open the report; an agent reading the conversation (bug_report_get) must not clear what the person has not seen",
  },
  "GET /api/v1/bug-reports/:id/attachments/:attachmentId": { none: BINARY },
  "GET /api/admin/bug-reports/": { tool: "bug_report_admin_list" },
  "GET /api/admin/bug-reports/:id": { tool: "bug_report_admin_get" },
  "GET /api/admin/bug-reports/summary": {
    none: "the counts behind the Admin's Reports link and the sidebar's mark; bug_report_admin_list answers the count per status, and each report's activity.newReply",
  },
  "GET /api/admin/bug-reports/:id/attachments/:attachmentId": { none: BINARY },
  "POST /api/admin/bug-reports/:id/messages": {
    tool: "bug_report_admin_reply",
  },
  "POST /api/admin/bug-reports/:id/read": {
    none: "clears the inbox's new-reply marker when the operator opens the report; an agent reading it (bug_report_admin_get) must not clear what the operator has not seen",
  },
  "PATCH /api/admin/bug-reports/:id": { tool: "bug_report_admin_update" },
  "POST /api/admin/bug-reports/:id/outcome": {
    tool: "bug_report_admin_update",
  },
  "POST /api/admin/bug-reports/:id/issue": {
    tool: "bug_report_issue_create",
  },
  "GET /api/admin/bug-report-destinations/": {
    tool: "bug_report_destination_list",
  },
  "POST /api/admin/bug-report-destinations/": {
    tool: "bug_report_destination_create",
  },
  "PATCH /api/admin/bug-report-destinations/:id": {
    tool: "bug_report_destination_update",
  },
  "DELETE /api/admin/bug-report-destinations/:id": {
    tool: "bug_report_destination_delete",
  },
  "POST /api/admin/bug-report-destinations/:id/test": {
    tool: "bug_report_destination_test",
  },
  "GET /api/admin/bug-report-destinations/:id/secret": {
    none: "a webhook's signing secret, shown to the operator on the Admin screen; no raw secret goes through MCP (docs/mcp.md), where a webhook answers secretSet",
  },
  "GET /api/admin/bug-report-destinations/:id/tracker": {
    tool: "bug_report_tracker_info",
  },
  "GET /api/admin/stats": { none: OVERSIGHT },
  // NOTE: fazer-ai/projects#1032. Its `pending=true` listing is the MCP tool; the rest is the Admin's oversight.
  "GET /api/admin/users": { tool: "operator_pending_accounts_list" },
  "GET /api/admin/users/pending-count": {
    none: "the count behind the mark on the Admin's Users link and the sidebar; operator_pending_accounts_list answers it as total",
  },
  "POST /api/admin/users/:id/verify": {
    tool: "operator_pending_account_verify",
  },
  "DELETE /api/admin/users/:id/pending": {
    tool: "operator_pending_account_reject",
  },
  "PATCH /api/admin/users/:id/organization-limit": {
    tool: "operator_user_organization_limit_set",
  },
  "GET /api/admin/deletions": { none: OVERSIGHT },
  "POST /api/admin/deletions/organizations": { none: OVERSIGHT },
  "GET /api/admin/deletions/organizations/:slug": { none: OVERSIGHT },
  "GET /api/admin/deletions/accounts": { none: OVERSIGHT },
  "POST /api/admin/deletions/accounts": { none: OVERSIGHT },
  "DELETE /api/admin/deletions/:id": { none: OVERSIGHT },
  "PATCH /api/admin/users/:id/role": {
    none: "a change of role stays with a person in a web session; an agent never promotes anyone",
  },
  "GET /api/v1/admin/agents": { tool: "admin_agents_list" },
  "DELETE /api/v1/admin/api-keys/:keyId": { none: SESSION },
  "GET /api/v1/admin/jobs": { none: OVERSIGHT },
  "POST /api/v1/admin/jobs/:id/retry": { none: OVERSIGHT },

  "GET /api/v1/agents": { none: SESSION },
  "POST /api/v1/agents": { none: SESSION },
  "PATCH /api/v1/agents/:id": { none: SESSION },
  "GET /api/v1/agents/:id/api-keys": { none: SESSION },
  "POST /api/v1/agents/:id/api-keys": { none: SESSION },
  "DELETE /api/v1/agents/:id/api-keys/:keyId": { none: SESSION },
  "PUT /api/v1/agents/:id/photo": { none: SESSION },
  "DELETE /api/v1/agents/:id/photo": { none: SESSION },
  "GET /api/v1/me/api-keys": { none: SESSION },
  "POST /api/v1/me/api-keys": { none: SESSION },
  "DELETE /api/v1/me/api-keys/:id": { none: SESSION },

  "GET /api/v1/me": { tool: "whoami" },
  "GET /api/v1/organization/usage": { tool: "organization_usage" },
  "GET /api/v1/organization/storage": { tool: "organization_usage" },
  "PATCH /api/v1/me": { tool: "profile_update" },
  "PUT /api/v1/me/photo": { tool: "profile_update" },
  "DELETE /api/v1/me/photo": { tool: "profile_update" },
  "PATCH /api/v1/me/owner": { tool: "owner_profile_update" },
  "PUT /api/v1/me/owner/photo": { tool: "owner_profile_update" },
  "DELETE /api/v1/me/owner/photo": { tool: "owner_profile_update" },
  "GET /api/v1/photos/:id": { none: BINARY },
  "GET /api/v1/me/notification-preferences": {
    tool: "notification_preferences_get",
  },
  "PATCH /api/v1/me/notification-preferences": {
    tool: "notification_preferences_update",
  },
  "GET /api/v1/me/push": { none: BROWSER_PUSH },
  "PUT /api/v1/me/push-subscription": { none: BROWSER_PUSH },
  "DELETE /api/v1/me/push-subscription": { none: BROWSER_PUSH },
  "POST /api/v1/me/push/test": { none: BROWSER_PUSH },

  "GET /api/v1/me/deletion": { tool: "account_deletion_get" },
  "POST /api/v1/me/deletion": { none: DELETION_SCHEDULE },
  "DELETE /api/v1/me/deletion": { tool: "account_deletion_cancel" },
  "GET /api/v1/me/account-deletion": { none: ACCOUNT_NOTICE },
  "DELETE /api/v1/me/account-deletion": { none: ACCOUNT_NOTICE },
  "POST /api/v1/me/account-deletion": { none: DELETION_SCHEDULE },
  "GET /api/v1/people": { tool: "people_search" },
  "GET /api/v1/organization": { tool: "organization_get" },
  "GET /api/v1/organization/members": { tool: "organization_members_list" },
  "GET /api/v1/organization/agent-instructions": {
    tool: "organization_agent_instructions_get",
  },
  "PUT /api/v1/organization/agent-instructions": {
    tool: "organization_agent_instructions_set",
  },
  "GET /api/v1/organization/deletion": { tool: "organization_deletion_get" },
  "POST /api/v1/organization/deletion": { none: DELETION_SCHEDULE },
  "DELETE /api/v1/organization/deletion": {
    tool: "organization_deletion_cancel",
  },
  "PATCH /api/v1/organization": { none: ORGANIZATION_SESSION },
  // NOTE: fazer-ai/projects#851. The card shown once after a Cloud sign-up, a page's own.
  "POST /api/v1/organization/naming-offer": { none: ORGANIZATION_SESSION },
  "PATCH /api/v1/organization/members/:userId": { none: ORGANIZATION_SESSION },
  "DELETE /api/v1/organization/members/:userId": {
    none: ORGANIZATION_SESSION,
  },
  "GET /api/v1/organization/invites": { none: INVITES },
  "POST /api/v1/organization/invites": { none: INVITES },
  "DELETE /api/v1/organization/invites/:id": { none: INVITES },
  "GET /api/auth/invites/:token": { none: INVITES },
  "POST /api/auth/invites/:token/accept": { none: INVITES },
  "GET /api/v1/me/organizations": { none: SWITCHER },
  "PUT /api/v1/me/last-organization": { none: SWITCHER },
  "POST /api/v1/organizations": { none: ORGANIZATION_SESSION },
  "GET /api/v1/people/:handle": { tool: "people_search" },
  "POST /api/v1/people/tasks/today": { tool: "people_today" },
  "GET /api/v1/people/:handle/tasks": { tool: "person_tasks" },
  "GET /api/v1/people/:handle/tasks/completed": { tool: "person_tasks" },
  "GET /api/v1/people/:handle/tasks/counts": { tool: "person_tasks" },
  "GET /api/v1/people/:handle/tasks/today": { tool: "person_tasks" },
  "GET /api/v1/people/:handle/tasks/upcoming": { tool: "person_tasks" },

  "GET /api/v1/projects/tree": { tool: "projects_tree" },
  "POST /api/v1/projects/": { tool: "project_create" },
  "GET /api/v1/projects/:id": { tool: "project_get" },
  "PATCH /api/v1/projects/:id": { tool: "project_update" },
  "PUT /api/v1/projects/:id/icon": { tool: "project_update" },
  "GET /api/v1/projects/:id/icon/:iconId": { none: BINARY },
  "DELETE /api/v1/projects/:id": { tool: "project_delete" },
  "POST /api/v1/projects/:id/archive": { tool: "project_archive" },
  "POST /api/v1/projects/:id/unarchive": { tool: "project_unarchive" },
  "POST /api/v1/projects/:id/move": { tool: "project_move" },
  "POST /api/v1/projects/:id/merge": { tool: "project_merge" },
  "GET /api/v1/projects/:id/audience": { tool: "project_audience" },
  "GET /api/v1/projects/:id/people": { tool: "people_search" },
  "GET /api/v1/projects/:id/comments": { tool: "project_comments" },
  "POST /api/v1/projects/:id/comments": { tool: "project_comment" },
  "GET /api/v1/projects/:id/tasks": { tool: "tasks_search" },
  "GET /api/v1/projects/:id/subscribers": { tool: "project_subscribers" },
  "GET /api/v1/projects/:id/subscribers/candidates": { none: PICKER },
  "PUT /api/v1/projects/:id/subscribers/:userId": { tool: "project_subscribe" },
  "DELETE /api/v1/projects/:id/subscribers/:userId": {
    tool: "project_subscribe",
  },
  "PUT /api/v1/projects/:id/subscription": { tool: "project_subscribe" },
  "DELETE /api/v1/projects/:id/subscription": { tool: "project_subscribe" },

  "GET /api/v1/statuses/": { tool: "workflows_list" },
  "PUT /api/v1/statuses/": { tool: "workflow_update" },
  "GET /api/v1/workflows": { tool: "workflows_list" },
  "GET /api/v1/workflows/:id": { tool: "workflows_list" },
  "POST /api/v1/workflows": { tool: "workflow_create" },
  "PATCH /api/v1/workflows/:id": { tool: "workflow_update" },
  "PUT /api/v1/workflows/:id/statuses": { tool: "workflow_update" },
  "DELETE /api/v1/workflows/:id": { tool: "workflow_delete" },
  "PUT /api/v1/projects/:id/workflow": { tool: "project_set_workflow" },

  "GET /api/v1/labels/": { tool: "labels_list" },
  "POST /api/v1/labels/": { tool: "label_create" },
  "PATCH /api/v1/labels/:id": { tool: "label_update" },
  "DELETE /api/v1/labels/:id": { tool: "label_delete" },

  "GET /api/v1/tasks": { tool: "tasks_search" },
  "POST /api/v1/tasks/search": { tool: "tasks_search" },
  "POST /api/v1/tasks": { tool: "task_create" },
  "GET /api/v1/tasks/:id": { tool: "task_get" },
  "PATCH /api/v1/tasks/:id": { tool: "task_update" },
  "DELETE /api/v1/tasks/:id": { tool: "task_delete" },
  "POST /api/v1/tasks/reorder": {
    none: "the manual order a person drags in a list; an agent orders by the fields it sorts on",
  },
  "GET /api/v1/tasks/trash": { tool: "tasks_trash" },
  "POST /api/v1/tasks/:id/restore": { tool: "task_restore" },
  "POST /api/v1/tasks/:id/purge": { tool: "task_purge" },
  "POST /api/v1/tasks/:id/complete": { tool: "task_complete" },
  "POST /api/v1/tasks/:id/reopen": { tool: "task_reopen" },
  "POST /api/v1/tasks/:id/move": { tool: "task_move" },
  "POST /api/v1/tasks/:id/merge": { tool: "task_merge" },
  "POST /api/v1/tasks/:id/unmerge": { tool: "task_unmerge" },
  "POST /api/v1/tasks/:id/description/checkbox": {
    tool: "task_checklist_toggle",
  },
  "GET /api/v1/tasks/:id/activity": { tool: "task_activity" },
  "GET /api/v1/tasks/:id/completions": { tool: "task_completions" },
  "GET /api/v1/tasks/:id/comments": { tool: "task_comments" },
  "POST /api/v1/tasks/:id/comments": { tool: "task_comment" },
  "GET /api/v1/tasks/:id/links": { tool: "task_get" },
  "POST /api/v1/tasks/:id/links": { tool: "task_link" },
  "DELETE /api/v1/tasks/:id/links/:linkId": { tool: "task_unlink" },
  "GET /api/v1/tasks/:id/attachments": { tool: "task_attachments_list" },
  "POST /api/v1/tasks/:id/attachments": { tool: "attachment_upload_begin" },
  "PUT /api/v1/tasks/:id/recurrence": { tool: "task_recurrence_set" },
  "DELETE /api/v1/tasks/:id/recurrence": { tool: "task_recurrence_remove" },
  "GET /api/v1/tasks/:id/recurrence/preview": {
    tool: "task_recurrence_preview",
  },
  "POST /api/v1/recurrence/preview": { tool: "task_recurrence_preview" },
  "GET /api/v1/tasks/:id/reminders": { tool: "task_reminders_list" },
  "POST /api/v1/tasks/:id/reminders": { tool: "task_reminder_add" },
  "DELETE /api/v1/tasks/:id/reminders/:reminderId": {
    tool: "task_reminder_remove",
  },
  "PATCH /api/v1/tasks/:id/reminders/:reminderId": {
    tool: "task_reminder_update",
  },
  // NOTE: fazer-ai/projects#1033 (docs/agent-sessions.md).
  "GET /api/v1/tasks/:id/agent-sessions": { tool: "task_agent_sessions" },
  "DELETE /api/v1/agent-sessions/:id": { tool: "agent_session_remove" },
  "GET /api/v1/me/resume-command-templates": {
    none: "the command a person's terminal runs to reopen a session, set in Settings → Agents and read by the projects CLI; a model never runs it",
  },
  "PATCH /api/v1/me/resume-command-templates": {
    none: "the command a person's terminal runs to reopen a session, set in Settings → Agents and read by the projects CLI; a model never runs it",
  },
  "POST /api/v1/tasks/:id/review": { tool: "task_review_request" },
  "DELETE /api/v1/tasks/:id/review": { tool: "task_review_cancel" },
  "POST /api/v1/tasks/:id/review/approve": { tool: "task_review_approve" },
  "POST /api/v1/tasks/:id/review/request-changes": {
    tool: "task_review_request_changes",
  },
  "POST /api/v1/tasks/:id/review/nudge": { tool: "task_review_nudge" },
  "GET /api/v1/tasks/:id/review/approvers": { none: PICKER },
  "GET /api/v1/tasks/:id/subscribers": { tool: "task_subscribers" },
  "GET /api/v1/tasks/:id/subscribers/candidates": { none: PICKER },
  "PUT /api/v1/tasks/:id/subscribers/:userId": { tool: "task_subscribe" },
  "DELETE /api/v1/tasks/:id/subscribers/:userId": { tool: "task_subscribe" },
  "PUT /api/v1/tasks/:id/subscription": { tool: "task_subscribe" },
  "DELETE /api/v1/tasks/:id/subscription": { tool: "task_subscribe" },

  "GET /api/v1/comments/:id/replies": { tool: "comment_replies" },
  "POST /api/v1/comments/:id/replies": { tool: "task_comment" },
  "GET /api/v1/comments/:id": {
    none: "where one comment is now, for the web app's block of drafts whose conversation a merge moved; an agent naming the task it saw on a reply or an edit is refused with comment_moved and the task the comment is on now",
  },
  "PATCH /api/v1/comments/:id": { tool: "comment_update" },
  "DELETE /api/v1/comments/:id": { tool: "comment_delete" },
  "POST /api/v1/comments/:id/checkbox": { tool: "comment_checklist_toggle" },
  "POST /api/v1/comments/:id/reactions": { tool: "comment_react" },
  "DELETE /api/v1/comments/:id/reactions": { tool: "comment_react" },
  "GET /api/v1/emoji/": { none: PICKER },
  "GET /api/v1/references": { none: PICKER },

  "GET /api/v1/attachments/limits": { tool: "attachment_limits" },
  "POST /api/v1/exports": { tool: "export_start" },
  "GET /api/v1/exports": { tool: "exports_list" },
  "GET /api/v1/exports/:id": { tool: "export_get" },
  "GET /api/v1/exports/personal-requests": {
    tool: "personal_export_request_get",
  },
  "POST /api/v1/exports/personal-requests": {
    tool: "personal_export_request_send",
  },
  "GET /api/v1/exports/:id/download": {
    none: "a binary answer (the zip); export_get gives the address, which the agent's client opens with its credential",
  },
  "DELETE /api/v1/exports/:id": {
    none: "cancelling an export is the web page's (docs/portability.md 10.3 lists no tool for it): an export only reads, so an agent that asked for one lets it finish",
  },
  "POST /api/v1/imports": { tool: "import_start" },
  "POST /api/v1/imports/:id/upload/begin": { tool: "import_upload_begin" },
  "PUT /api/v1/imports/:id/upload": {
    none: "a binary body (the archive), on a server with no bucket: import_upload_begin hands the address, which the agent's client sends to with its credential",
  },
  "POST /api/v1/imports/:id/upload/complete": {
    tool: "import_upload_complete",
  },
  "GET /api/v1/imports/:id/undo": { tool: "import_undo_preview" },
  "POST /api/v1/imports/:id/undo": { tool: "import_undo" },
  "GET /api/v1/imports": { tool: "import_list" },
  "GET /api/v1/imports/:id": { tool: "import_get" },
  "PUT /api/v1/imports/:id/mapping": { tool: "import_mapping_set" },
  "POST /api/v1/imports/:id/apply": { tool: "import_apply" },
  "DELETE /api/v1/imports/:id": {
    none: "cancelling an import is the web page's and REST's, as for the export (docs/portability.md 10.3 lists no tool for it)",
  },
  "POST /api/v1/attachments/:id/complete": {
    tool: "attachment_upload_complete",
  },
  "GET /api/v1/attachments/:id/content": { tool: "attachment_url" },
  "GET /api/v1/attachments/:id/preview": { none: VIEWER },
  "GET /api/v1/attachments/:id/text": { none: VIEWER },
  "DELETE /api/v1/attachments/:id": { tool: "attachment_delete" },
  "POST /api/v1/attachments/:id/restore": { tool: "attachment_restore" },

  "GET /api/v1/views/mine": { tool: "views_mine" },
  "GET /api/v1/views/mine/today": { tool: "views_today" },
  "GET /api/v1/views/mine/upcoming": { tool: "views_upcoming" },
  "GET /api/v1/views/today": { tool: "views_today" },
  "GET /api/v1/views/upcoming": { tool: "views_upcoming" },
  "GET /api/v1/views/counts": { tool: "views_counts" },
  "GET /api/v1/views/reviews": { tool: "views_reviews" },
  "GET /api/v1/saved-views/": { tool: "saved_views_list" },
  "POST /api/v1/saved-views/": { tool: "saved_view_create" },
  "GET /api/v1/saved-views/:id": { tool: "saved_views_list" },
  "PATCH /api/v1/saved-views/:id": { tool: "saved_view_update" },
  "DELETE /api/v1/saved-views/:id": { tool: "saved_view_delete" },
  "GET /api/v1/saved-views/:id/tasks": { tool: "saved_view_tasks" },

  "GET /api/v1/webhooks/": { tool: "webhooks_list" },
  "POST /api/v1/webhooks/": { tool: "webhook_create" },
  "PATCH /api/v1/webhooks/:id": { tool: "webhook_update" },
  "DELETE /api/v1/webhooks/:id": { tool: "webhook_delete" },
  "GET /api/v1/webhooks/:id/secret": { none: WEBHOOK_SECRET },
  "POST /api/v1/webhooks/:id/secret": { tool: "webhook_secret_replace" },
  "POST /api/v1/webhooks/:id/test": { tool: "webhook_test" },
  "GET /api/v1/webhooks/:id/deliveries": { tool: "webhook_deliveries" },
  "POST /api/v1/webhooks/:id/deliveries/:deliveryId/redeliver": {
    tool: "webhook_redeliver",
  },

  "GET /api/v1/notifications": { tool: "notifications_list" },
  "GET /api/v1/notifications/counts": { tool: "notifications_list" },
  "POST /api/v1/notifications/read": { tool: "notifications_read" },
  "POST /api/v1/notifications/unread": { tool: "notifications_unread" },
  "POST /api/v1/notifications/archive": { tool: "notifications_archive" },

  "GET /api/v1/changes": { tool: "changes_since" },
};
