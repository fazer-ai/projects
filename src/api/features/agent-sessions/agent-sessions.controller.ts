import { Type } from "@sinclair/typebox";
import { Elysia, t } from "elysia";
import {
  AGENT_SESSIONS_DEFAULT_LIMIT,
  AGENT_SESSIONS_MAX_LIMIT,
  AgentSessionNotFoundError,
  agentSessionsOfTask,
  announceSessions,
  removeAgentSession,
} from "@/api/features/agent-sessions/agent-sessions.service";
import {
  MAX_RESUME_TEMPLATES,
  ResumeTemplateRuleError,
  resumeTemplatesOf,
  updateResumeTemplates,
} from "@/api/features/agent-sessions/resume-templates.service";
import {
  MAX_PAGINATION_OFFSET,
  visibilityUserIdOf,
} from "@/api/features/core/principals/principals.service";
import { IdParam, taskRef } from "@/api/features/tasks/tasks/tasks.http";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import prisma from "@/api/lib/prisma";
import { RESUME_TEMPLATE_MAX } from "@/shared/agent-sessions";
import { parseId } from "@/shared/ids";

export function agentSessionNotFound() {
  return {
    error: translate("errors.agentSessionNotFound", "Agent session not found"),
  };
}

export function resumeTemplateRefusal(error: ResumeTemplateRuleError) {
  const messages: Record<ResumeTemplateRuleError["code"], string> = {
    resume_template_client: translate(
      "errors.resumeTemplateClient",
      "A client name is lowercase letters, digits, dots, dashes or underscores, up to 64, or * for every other client",
    ),
    resume_template_length: translate(
      "errors.resumeTemplateLength",
      "A command template has 1 to {{max}} characters",
      { max: RESUME_TEMPLATE_MAX },
    ),
    resume_template_id: translate(
      "errors.resumeTemplateId",
      "A command template must contain {id}, where the session id goes",
    ),
    resume_template_position: translate(
      "errors.resumeTemplatePosition",
      "A command template is one line: one command whose first word is your own program (not a shell or shell keyword, env, sudo, exec and the like, an assignment or a placeholder), followed by plain words, {id} and {cwd}, optionally after cd {cwd} && or inside if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { ... }",
    ),
    resume_template_limit: translate(
      "errors.resumeTemplateLimit",
      "A person keeps at most {{max}} command templates",
      { max: MAX_RESUME_TEMPLATES },
    ),
  };
  return { error: messages[error.code], code: error.code };
}

// NOTE: a rule a template breaks names itself in `code`, so the settings screen words each one.
const TEMPLATE_RULE_REFUSAL = t.Object(
  {
    error: t.String(),
    code: t.Optional(
      t.Union(
        [
          t.Literal("resume_template_client"),
          t.Literal("resume_template_length"),
          t.Literal("resume_template_id"),
          t.Literal("resume_template_position"),
          t.Literal("resume_template_limit"),
        ],
        {
          description: docText(
            "openapi.agentSessions.theTemplateRuleTheBody",
            "The template rule the body breaks.",
          ),
        },
      ),
    ),
  },
  {
    description: docText(
      "openapi.agentSessions.aTemplateRuleRefusedThe",
      "A template rule refused the body (`code` names it), or the body failed the schema.",
    ),
  },
);

// NOTE: at most twice the templates a person keeps, which is enough to replace every one of them in
// one request, so the work of a PATCH is bounded by its schema (Codex r1 on #1037).
const TemplatesBody = t.Object(
  {
    templates: t.Record(
      t.String({ maxLength: 64 }),
      t.Union([t.String({ maxLength: RESUME_TEMPLATE_MAX + 100 }), t.Null()]),
      {
        maxProperties: MAX_RESUME_TEMPLATES * 2,
        description: docText(
          "openapi.agentSessions.resumeTemplateUpdates",
          "Map of clients to templates, with at most 40 entries. Omit a client to keep its template or send `null` to restore its default. Each template must have 1 to 1000 characters and include `{id}`. Use `{id}` and `{cwd}` only as standalone arguments, unquoted or alone inside quotes, and never as the first word.",
        ),
      },
    ),
  },
  { additionalProperties: false },
);

const SessionsPage = t.Object({
  limit: t.Optional(
    t.Numeric({
      minimum: 1,
      maximum: AGENT_SESSIONS_MAX_LIMIT,
      multipleOf: 1,
      description: docText(
        "openapi.agentSessions.sessionPageLimit",
        "Maximum number of sessions to return. Defaults to 20.",
      ),
    }),
  ),
  offset: t.Optional(
    t.Numeric({ minimum: 0, maximum: MAX_PAGINATION_OFFSET, multipleOf: 1 }),
  ),
});

// NOTE: the 200s as they are answered, published in the spec only (`successResponses`, nothing
// validates a 2xx at runtime). Codex r8 on #1037.
const AgentSessionDoc = t.Object({
  id: t.String(),
  taskId: t.String(),
  client: t.String(),
  sessionId: t.String(),
  cwd: t.Union([t.String(), t.Null()], {
    description: docText(
      "openapi.agentSessions.sessionWorkingDirectory",
      "The working directory on the machine where the session ran, if recorded.",
    ),
  }),
  url: t.Union([t.String(), t.Null()]),
  title: t.Union([t.String(), t.Null()]),
  wrote: t.Boolean({
    description: docText(
      "openapi.agentSessions.sessionWrote",
      "Whether the session wrote to the task. `false` means it only read the task.",
    ),
  }),
  firstSeenAt: t.String({ format: "date-time" }),
  lastSeenAt: t.String({ format: "date-time" }),
  agent: t.Object({
    id: t.String(),
    handle: t.String(),
    name: t.Union([t.String(), t.Null()]),
  }),
});
const SessionsPageDoc = t.Object({
  data: t.Array(AgentSessionDoc),
  // NOTE: TypeBox's own integers: Elysia's `t.Integer` also takes a string, which a response never
  // is (Codex r1 on #1040).
  total: Type.Integer({ minimum: 0 }),
  limit: Type.Integer({ minimum: 1 }),
  offset: Type.Integer({ minimum: 0 }),
  anyRecorded: t.Boolean({
    description: docText(
      "openapi.agentSessions.anySessionRecorded",
      "Whether the person has a recorded session on any task in the organization.",
    ),
  }),
});
const RemovedSessionDoc = t.Object({
  deleted: t.Object({ id: t.String() }),
});
const TemplatesDoc = t.Object({
  templates: t.Record(t.String(), t.String()),
});

export const agentSessionsController = new Elysia({
  prefix: "/v1",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .get(
    "/tasks/:id/agent-sessions",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      const id = await taskRef(principal.orgId, params.id);
      const page =
        id === null
          ? null
          : await agentSessionsOfTask(principal, id, {
              limit: query.limit ?? AGENT_SESSIONS_DEFAULT_LIMIT,
              offset: query.offset ?? 0,
            });
      if (!page) {
        set.status = 404;
        return { error: translate("errors.taskNotFound", "Task not found") };
      }
      return page;
    },
    {
      requireScope: "read",
      params: IdParam,
      query: SessionsPage,
      detail: {
        ...doc(
          docText(
            "openapi.agentSessions.listATaskSAgentSessions.summary",
            "List a task's agent sessions",
          ),
          docText(
            "openapi.agentSessions.listATaskSAgentSessions.description",
            "Lists the caller's agent sessions that touched the task, most recently seen first. When an agent calls, it sees its owner's sessions.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.agentSessions.theTaskSAgentSessions",
              "A page of the person’s agent sessions for the task. `data` is empty when the person has no sessions on this task.",
            ),
            SessionsPageDoc,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .delete(
    "/agent-sessions/:id",
    async ({ requirePrincipal, params, set, headers, request }) => {
      const principal = await requirePrincipal();
      const id = parseId(params.id);
      if (id === null) {
        set.status = 404;
        return agentSessionNotFound();
      }
      let removedTask: bigint | null = null;
      const result = await withRequestIdempotency<
        { deleted: { id: string } } | { error: string }
      >({
        principalUserId: principal.user.id,
        orgId: principal.orgId,
        actorKeyId: principal.keyId,
        actorOAuthClientId: principal.oauthClientId ?? null,
        method: request.method,
        path: new URL(request.url).pathname,
        idempotencyKey: headers["idempotency-key"] ?? null,
        body: null,
        translate,
        run: async (tx) => {
          try {
            const removed = await removeAgentSession(principal, id, tx);
            removedTask = removed.taskId;
            return { status: 200, body: { deleted: { id: removed.id } } };
          } catch (error) {
            if (error instanceof AgentSessionNotFoundError) {
              return { status: 404, body: agentSessionNotFound() };
            }
            throw error;
          }
        },
      });
      set.status = result.status;
      if (result.replayed) set.headers["idempotent-replayed"] = "true";
      // NOTE: after the commit, and only for a removal that ran now, never for a replay.
      if (removedTask !== null && !result.replayed) {
        await announceSessions(principal.orgId, visibilityUserIdOf(principal), [
          removedTask,
        ]);
      }
      return result.body;
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.agentSessions.removeAnAgentSession.summary",
            "Remove an agent session from its task",
          ),
          docText(
            "openapi.agentSessions.removeAnAgentSession.description",
            "Removes one of the caller’s session links. An agent removes a link belonging to its owner. The session stays in the agent’s client and is linked again the next time it calls on the task.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.agentSessions.theRemovedSession",
              "The removed link.",
            ),
            RemovedSessionDoc,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: errors(401, 403, 404, 409, 422, 503),
    },
  )
  .get(
    "/me/resume-command-templates",
    async ({ requirePrincipal }) => {
      const principal = await requirePrincipal();
      return {
        templates: await resumeTemplatesOf(
          prisma,
          visibilityUserIdOf(principal),
        ),
      };
    },
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText(
            "openapi.agentSessions.readMyResumeTemplates.summary",
            "Read my resume command templates",
          ),
          docText(
            "openapi.agentSessions.readMyResumeTemplates.description",
            "Returns your custom command templates for reopening agent sessions. If a client has no custom template, use its platform default when available. If neither exists, copy the session ID as-is.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.agentSessions.theTemplates",
              "The templates the person changed, keyed by agent client. `*` is the template for all other clients. When filling in `{id}` with the session ID and `{cwd}` with the session directory, quote each value for the shell.",
            ),
            TemplatesDoc,
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .patch(
    "/me/resume-command-templates",
    async ({ requirePrincipal, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const owner = visibilityUserIdOf(principal);
      const result = await withRequestIdempotency<
        | { templates: Record<string, string> }
        | ReturnType<typeof resumeTemplateRefusal>
      >({
        principalUserId: principal.user.id,
        orgId: principal.orgId,
        actorKeyId: principal.keyId,
        actorOAuthClientId: principal.oauthClientId ?? null,
        method: request.method,
        path: new URL(request.url).pathname,
        idempotencyKey: headers["idempotency-key"] ?? null,
        body,
        translate,
        run: async (tx) => {
          try {
            return {
              status: 200,
              body: {
                templates: await updateResumeTemplates(
                  tx,
                  owner,
                  body.templates,
                ),
              },
            };
          } catch (error) {
            if (error instanceof ResumeTemplateRuleError) {
              return { status: 422, body: resumeTemplateRefusal(error) };
            }
            throw error;
          }
        },
      });
      set.status = result.status;
      if (result.replayed) set.headers["idempotent-replayed"] = "true";
      return result.body;
    },
    {
      // NOTE: the person's own session only, never an agent's key: the template is a command the
      // person runs on their machine, and global, so an agent of one organization could otherwise
      // change what the person runs for every other (Codex r1 on #1037). The CLI only reads it.
      requireSessionScope: "write",
      body: TemplatesBody,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.agentSessions.changeMyResumeTemplates.summary",
            "Change my resume command templates",
          ),
          docText(
            "openapi.agentSessions.changeMyResumeTemplates.description",
            "Updates resume command templates for the signed-in person. This operation requires the person's own session.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.agentSessions.theTemplatesAfterTheChange",
              "The templates after the change.",
            ),
            TemplatesDoc,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...errors(401, 403, 409, 503),
        422: TEMPLATE_RULE_REFUSAL,
      },
    },
  );
