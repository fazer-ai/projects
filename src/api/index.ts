import { openapi } from "@elysiajs/openapi";
import Elysia from "elysia";
import { aboutController } from "@/api/features/about/about.controller";
import { adminController } from "@/api/features/admin/admin.controller";
import { agentSessionsController } from "@/api/features/agent-sessions/agent-sessions.controller";
import { attachmentsController } from "@/api/features/attachments/attachments.controller";
import { authController } from "@/api/features/auth/auth.controller";
import { identityProofController } from "@/api/features/auth/identity-proof.controller";
import { twoFactorController } from "@/api/features/auth/two-factor.controller";
import {
  adminBugReportsController,
  bugReportDestinationsController,
  bugReportsController,
} from "@/api/features/bug-reports/bug-reports.controller";
import { activityController } from "@/api/features/core/activity/activity.controller";
import { jobsController } from "@/api/features/core/jobs/jobs.controller";
import {
  adminAgentsController,
  agentsController,
} from "@/api/features/core/principals/agents.controller";
import { photosController } from "@/api/features/core/principals/photos.controller";
import { principalsController } from "@/api/features/core/principals/principals.controller";
import {
  deletionAdminController,
  organizationDeletionController,
} from "@/api/features/deletion/deletion.controller";
import { emojiController } from "@/api/features/emoji/emoji.controller";
import { forgesController } from "@/api/features/forges/forges.controller";
import { healthController } from "@/api/features/health/health.controller";
import { i18nController } from "@/api/features/i18n/i18n.controller";
import { mcpController } from "@/api/features/mcp/mcp.controller";
import {
  mcpAdminController,
  mcpMeController,
} from "@/api/features/mcp/mcp-connections.controller";
import { mcpOAuthController } from "@/api/features/mcp/mcp-oauth.controller";
import { notificationsController } from "@/api/features/notifications/notifications.controller";
import { pushController } from "@/api/features/notifications/push/push.controller";
import { invitesController } from "@/api/features/organizations/invites.controller";
import { organizationsController } from "@/api/features/organizations/organizations.controller";
import { passkeysController } from "@/api/features/passkeys/passkeys.controller";
import { exportsController } from "@/api/features/portability/exports.controller";
import { importsController } from "@/api/features/portability/imports.controller";
import { realtimeController } from "@/api/features/realtime/realtime.controller";
import { commentsController } from "@/api/features/tasks/comments/comments.controller";
import { labelsController } from "@/api/features/tasks/labels/labels.controller";
import { linksController } from "@/api/features/tasks/links/links.controller";
import { projectsController } from "@/api/features/tasks/projects/projects.controller";
import { recurrenceController } from "@/api/features/tasks/recurrence/recurrence.controller";
import { referencesController } from "@/api/features/tasks/references/references.controller";
import { remindersController } from "@/api/features/tasks/reminders/reminders.controller";
import { reviewApproversController } from "@/api/features/tasks/reviews/approvers.controller";
import { reviewsController } from "@/api/features/tasks/reviews/reviews.controller";
import { statusesController } from "@/api/features/tasks/statuses/statuses.controller";
import {
  projectSubscriptionsController,
  subscriptionsController,
} from "@/api/features/tasks/subscriptions/subscriptions.controller";
import { ANSWERED_CODES } from "@/api/features/tasks/tasks/refusal-codes";
import { tasksController } from "@/api/features/tasks/tasks/tasks.controller";
import { personViewsController } from "@/api/features/tasks/views/person-views.controller";
import { savedViewsController } from "@/api/features/tasks/views/saved-views.controller";
import { searchController } from "@/api/features/tasks/views/views.controller";
import { workflowsController } from "@/api/features/tasks/workflows/workflows.controller";
import { updatesController } from "@/api/features/updates/updates.controller";
import { usageController } from "@/api/features/usage/usage.controller";
import { webhooksController } from "@/api/features/webhooks/webhooks.controller";
import { HOST_COOKIE_NAME } from "@/api/lib/auth";
import {
  docText,
  hoistRequestDocs,
  hoistSuccessResponses,
} from "@/api/lib/openapi";
import { schemaComponents } from "@/api/lib/response-schemas";
import config from "@/config";
import { FilterNodeSchema, TaskSortSchema } from "@/shared/filter-dsl";

const api = new Elysia()
  // NOTE: fazer-ai/projects#997. The success a route publishes through `successResponses` rides an
  // extension the plugin copies through; the committed document gets it under `responses` from the
  // normalizer, and the served one (`/api/docs/json`, read by Scalar) from here, so the live docs show
  // the same 200 and the same request annotations (field descriptions, the Idempotency-Key header), under either spelling Elysia serves (`/api/docs/json/` too). The plugin caches the
  // document, and the move is idempotent.
  .onAfterHandle(({ path, response }) => {
    if (
      config.env !== "production" &&
      /\/docs\/json\/?$/.test(path) &&
      response !== null &&
      typeof response === "object" &&
      "paths" in response &&
      response.paths !== null &&
      typeof response.paths === "object"
    ) {
      hoistSuccessResponses(response.paths as Record<string, unknown>);
      hoistRequestDocs(response.paths as Record<string, unknown>);
    }
  })
  // API docs (Scalar) — DEV ONLY (enabled:false in prod skips the routes + spec entirely). Mounted
  // on the API instance so the OpenAPI spec is generated ONLY from the API route schemas, never the
  // SPA/static/catch-all routes (which crash the spec walker). Served at /api/docs (+ /api/docs/json).
  .use(
    openapi({
      enabled: config.env !== "production",
      path: "/docs",
      documentation: {
        // NOTE: The plugin is mounted on the API instance, so it generates paths
        // relative to it ("/auth/me"), while app.ts mounts that instance under
        // `.group("/api")`. Without this the spec advertises paths that resolve to
        // the SPA catch-all (200 text/html, not even an honest 404), so Scalar's
        // "Try it" and any client generated from the spec silently hit the wrong URL.
        servers: [{ url: "/api" }],
        components: {
          // NOTE: The routes' `filter` and `sort` accept any JSON at runtime (the shared validators
          // check them and name the invalid node) and point here with a `$ref` for the document.
          schemas: {
            FilterNode: FilterNodeSchema,
            TaskSort: TaskSortSchema,
            ...schemaComponents(),
          },
          securitySchemes: {
            sessionCookie: {
              type: "apiKey",
              in: "cookie",
              name: HOST_COOKIE_NAME,
              description: docText(
                "openapi.api.sessionJwtSetByThe",
                "Session JWT set by the sign-in routes in an HttpOnly cookie, `__Host-projects_session` in production over HTTPS and `projects_session` elsewhere. `bun setup` renames the cookie for each project.",
              ),
            },
            bearerToken: {
              type: "http",
              scheme: "bearer",
              description: docText(
                "openapi.api.anAgentSApiKey",
                "An agent's API key (`fzp_...`), minted by the agent's owner in the web app (POST /api/v1/agents/:id/api-keys). A Bearer header takes precedence over the cookie. Failures answer 401 with `WWW-Authenticate: Bearer realm=\"projects\"`.",
              ),
            },
          },
        },
        // NOTE: The default requirement, so an operation only has to say something when it differs:
        // either credential authenticates. The public ones (/auth/*, /health, /i18n/locales) opt out
        // with `security: []`. The legacy cookie-only routes (/admin/*) still accept only the cookie
        // at runtime; they are on their way out in favour of /v1.
        security: [{ sessionCookie: [] }, { bearerToken: [] }],
        info: {
          title: `${config.packageInfo.name} API`,
          version: config.packageInfo.version,
          description: docText(
            "openapi.api.restApiDocumentationAutoGenerated",
            "REST API documentation, auto-generated from the route schemas. Dev-only.",
          ),
          license: { name: config.packageInfo.license },
        },
        // NOTE: every controller assigns a matching instance-level `tags`. Keep this list in
        // sync — a tag declared here with no operations shows as an empty group; an operation
        // with no tag shows loose at the bottom of the list.
        tags: [
          {
            name: "Forges",
            description: docText(
              "openapi.api.forges",
              "Your own GitHub and Forgejo accounts, through which a linked file opens inside a task.",
            ),
          },
          {
            name: "Auth",
            description: docText(
              "openapi.api.authenticationAccountLinkingFirstRun",
              "Authentication, account linking & first-run setup.",
            ),
          },
          {
            name: "Principals",
            description: docText(
              "openapi.api.whoIsCallingTheCurrent",
              "Who is calling: the current principal, people search, the calling key itself.",
            ),
          },
          {
            name: "Organizations",
            description: docText(
              "openapi.api.theCurrentOrganizationItsName",
              "The current organization: its name and address, its members and their roles, and the organizations the signed-in person is in.",
            ),
          },
          {
            name: "Agents",
            description: docText(
              "openapi.api.aPersonSOwnAgents",
              "A person's own agents and their API keys, managed from the web session only.",
            ),
          },
          {
            name: "MCP",
            description: docText(
              "openapi.api.signingMcpClientsInWith",
              "Signing MCP clients in with OAuth 2.1 (each grant acts as one of the person's agents), and managing the connected clients.",
            ),
          },
          {
            name: "Admin",
            description: docText(
              "openapi.api.userAdministrationOversightOfEvery",
              "User administration, oversight of every agent and key, job queue.",
            ),
          },
          {
            name: "Activity",
            description: docText(
              "openapi.api.theAuditTrailAsA",
              "The audit trail as a feed: what changed since a cursor, for an agent that polls.",
            ),
          },
          {
            name: "Projects",
            description: docText(
              "openapi.api.theProjectTreeCreateMove",
              "The project tree: create, move, merge, archive, per-project privacy and the personal project.",
            ),
          },
          {
            name: "Tasks",
            description: docText(
              "openapi.api.tasksWithAPartialPatch",
              "Tasks with a partial PATCH, complete and reopen, move and reorder; links between tasks and subscriptions; the global statuses and labels. A 422 that a rule of these routes refuses, or one of projects, saved views, comments, reviews, workflows, attachments or recurrence, names the rule in `code`: {{codes}}.",
              {
                codes: ANSWERED_CODES.map((code) => `\`${code}\``).join(", "),
              },
            ),
          },
          {
            name: "Comments",
            description: docText(
              "openapi.api.commentsOnTasksAndProjects",
              "Comments on tasks and projects, with @mentions parsed by the server.",
            ),
          },
          {
            name: "Attachments",
            description: docText(
              "openapi.api.taskFilesInAPrivate",
              "Task files in a private bucket: a presigned upload straight to it, a short-lived download through the app, visible exactly when the task is.",
            ),
          },
          {
            name: "Exports",
            description: docText(
              "openapi.api.theExportOfThe",
              "Exports of the organization and each person’s Pessoal are generated by a background job as ZIP archives. They are available for download through the app for seven days.",
            ),
          },
          {
            name: "Imports",
            description: docText(
              "openapi.api.theImportOfOurOwnFormat",
              "Imports from a fazer.ai projects export include an import run, a plan, manual mapping of people, application of the plan and a report.",
            ),
          },
          {
            name: "Search",
            description: docText(
              "openapi.api.taskSearchWithTheFilter",
              "Task search with the filter DSL, the My tasks/Today/Upcoming views, their counters and saved views.",
            ),
          },
          {
            name: "Webhooks",
            description: docText(
              "openapi.api.webhooks",
              "Addresses that are told about what happens to tasks and projects, with the history of what was sent.",
            ),
          },
          {
            name: "Recurrence",
            description: docText(
              "openapi.api.aTaskSRecurrenceRule",
              "A task's recurrence rule (RRULE, shorthands, offset), its preview and the history of its completed occurrences.",
            ),
          },
          {
            name: "Notifications",
            description: docText(
              "openapi.api.theNotificationInboxAndThe",
              "The notification Inbox and the preferences that route each event to the web.",
            ),
          },
          {
            name: "Bug reports",
            description: docText(
              "openapi.api.reportAProblemToTheOperator",
              "Report a problem to the operator of this instance, follow its conversation, and the operator's list of reports and destinations. Off unless BUG_REPORTS_ENABLED is true.",
            ),
          },
          {
            name: "Usage",
            description: docText(
              "openapi.api.theOrganizationSUsageAgainst",
              "The organization's usage against its limits: seats, storage, agents and the API requests of each day.",
            ),
          },
          {
            name: "System",
            description: docText(
              "openapi.api.healthI18nRealtime",
              "Health, i18n & realtime.",
            ),
          },
        ],
      },
    }),
  )
  .use(authController)
  .use(twoFactorController)
  .use(passkeysController)
  .use(identityProofController)
  .use(forgesController)
  .use(principalsController)
  .use(organizationsController)
  .use(organizationDeletionController)
  .use(invitesController)
  .use(usageController)
  .use(agentsController)
  .use(photosController)
  .use(adminAgentsController)
  .use(jobsController)
  .use(activityController)
  .use(projectsController)
  .use(emojiController)
  .use(tasksController)
  .use(linksController)
  .use(referencesController)
  .use(subscriptionsController)
  .use(projectSubscriptionsController)
  .use(commentsController)
  .use(attachmentsController)
  .use(exportsController)
  .use(importsController)
  .use(recurrenceController)
  .use(remindersController)
  .use(agentSessionsController)
  .use(reviewsController)
  .use(reviewApproversController)
  .use(statusesController)
  .use(workflowsController)
  .use(labelsController)
  .use(searchController)
  .use(personViewsController)
  .use(savedViewsController)
  .use(webhooksController)
  .use(notificationsController)
  .use(bugReportsController)
  .use(pushController)
  // NOTE: The MCP transport lives under /api like everything else (so the rate limiters and the
  // error handler cover it), but it is not REST: its routes are hidden from the OpenAPI document.
  .use(mcpController)
  .use(mcpOAuthController)
  .use(mcpMeController)
  .use(mcpAdminController)
  .use(healthController)
  .use(i18nController)
  .use(aboutController)
  .use(updatesController)
  .use(adminController)
  .use(adminBugReportsController)
  .use(bugReportDestinationsController)
  .use(deletionAdminController)
  .use(realtimeController);

export default api;
