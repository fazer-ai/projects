import { Elysia, t } from "elysia";
import {
  ApiKeyCreateBody,
  ApiKeyCreated,
  ApiKeyIdParam,
  resolveKeyExpiry,
  serializeApiKey,
  uniqueScopes,
} from "@/api/features/core/api-keys/api-keys.http";
import {
  createApiKey,
  findApiKeyHolder,
  listApiKeys,
  revokeApiKey,
} from "@/api/features/core/api-keys/api-keys.service";
import { avatarUrlOf } from "@/api/features/core/principals/avatar";
import {
  AgentSchema,
  ApiKeySchema,
  OversightPageSchema,
} from "@/api/features/core/principals/principals.schemas";
import {
  AgentLimitError,
  type AgentListItem,
  type AgentSummary,
  createAgent,
  getOwnedAgent,
  HANDLE_MAX_LENGTH,
  HANDLE_SCHEMA_PATTERN,
  HandleTakenError,
  InvalidHandleError,
  InvalidTimezoneError,
  listAgentsForOversight,
  listOwnedAgents,
  NAME_MAX_LENGTH,
  type OversightAgent,
  updateAgent,
} from "@/api/features/core/principals/principals.service";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import { holdIssuingSession } from "@/api/lib/issuing-session";
import {
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  pagedErrors,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { PAGE_QUERY, pageQueryDocs } from "@/api/lib/page-query";
import {
  count,
  extend,
  listSchema,
  nullableDateTime,
  SuccessSchema,
} from "@/api/lib/response-schemas";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { ADMIN_AGENTS_PAGE_SIZE } from "@/shared/page-limits";

function serializeAgent(agent: AgentSummary) {
  return {
    id: agent.id.toString(),
    handle: agent.handle,
    name: agent.name,
    kind: agent.kind,
    timezone: agent.timezone,
    ownerId: agent.ownerId?.toString() ?? null,
    // NOTE: always null today: an agent is drawn as the bot glyph (fazer-ai/projects#208).
    avatarUrl: avatarUrlOf(agent),
    isDefault: agent.isDefaultAgent,
    deactivatedAt: agent.deactivatedAt,
    createdAt: agent.createdAt,
  };
}

// NOTE: The list carries what the screen shows per agent without a request per row: how many keys
// still authenticate and when any of them was last used.
function serializeAgentListItem(agent: AgentListItem) {
  return {
    ...serializeAgent(agent),
    activeKeyCount: agent.activeKeyCount,
    lastUsedAt: agent.lastUsedAt,
  };
}

function serializeOversightAgent(agent: OversightAgent) {
  return {
    ...serializeAgent(agent),
    owner: agent.owner && {
      id: agent.owner.id.toString(),
      handle: agent.owner.handle,
      name: agent.owner.name,
      email: agent.owner.email,
      role: agent.owner.role,
      deactivatedAt: agent.owner.deactivatedAt,
    },
    apiKeys: agent.apiKeys.map(serializeApiKey),
  };
}

const AgentIdParam = t.Object({ id: t.String({ pattern: ID_PATTERN }) });

const agentNotFound = () => ({
  error: translate("errors.agentNotFound", "Agent not found"),
});

const apiKeyNotFound = () => ({
  error: translate("errors.apiKeyNotFound", "API key not found"),
});

// NOTE: One lookup for every route under /agents/:id, scoped to the caller: someone else's agent, a
// human's id and an id no row can have (`parseId` null) are all the same 404, and nothing about
// another person's agents leaks through the status.
const findOwnedAgent = async (ownerId: bigint, raw: string) => {
  const id = parseId(raw);
  return id === null ? null : getOwnedAgent(ownerId, id);
};

// NOTE: A person's own agents (fazer-ai/projects#80). Every route is the browser session's alone
// (`requireSessionScope`): an agent's key cannot create agents or mint keys, whatever its scopes.
// The caller is the owner, always: there is no parameter that names someone else, so the only way
// to reach another person's agent is an id, and an id that is not the caller's is a 404.

// NOTE: fazer-ai/projects#694 (docs/saas.md, section 3.5). The 409 of one live agent too many, with
// `code` and the `limit`, so a client can say how many a person may have.
const AgentLimitErrorResponse = t.Object(
  {
    error: t.String(),
    code: t.Optional(t.Literal("agent_limit")),
    limit: t.Optional(t.Integer()),
  },
  {
    description: docText(
      "openapi.principals.conflictTheHandleIsTaken",
      "Conflict: the handle is taken, or one more live agent would pass the limit per person (`code: agent_limit`, with the `limit`).",
    ),
  },
);

function agentLimitBody(error: AgentLimitError) {
  return {
    error: translate(
      "errors.agentLimit",
      "You already have {{limit}} active agents, the limit per person. Deactivate one to make room.",
      { limit: error.limit },
    ),
    code: "agent_limit" as const,
    limit: error.limit,
  };
}

export const agentsController = new Elysia({
  prefix: "/v1",
  tags: ["Agents"],
})
  .use(authPlugin)
  .get(
    "/agents",
    async ({ requirePrincipal }) => {
      const principal = await requirePrincipal();
      return {
        data: (await listOwnedAgents(principal.user.id)).map(
          serializeAgentListItem,
        ),
      };
    },
    {
      requireSessionScope: "read",
      detail: {
        ...sessionDoc(
          docText("openapi.principals.listMyAgents.summary", "List my agents"),
          docText(
            "openapi.principals.listMyAgents.description",
            "The caller's agents, the default one first and then by handle, deactivated ones included. `activeKeyCount` counts the keys that would authenticate now (not revoked, not expired); `lastUsedAt` is the latest use across all of the agent's keys, revoked ones included. Web session only: an API key gets 403.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.theCallerSAgents",
              "The caller's agents.",
            ),
            listSchema(
              extend(AgentSchema, {
                activeKeyCount: count,
                lastUsedAt: nullableDateTime,
              }),
            ),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .post(
    "/agents",
    async ({ body, set, headers, request, requirePrincipal }) => {
      const principal = await requirePrincipal();
      try {
        // NOTE: Without the ledger a retry that lost the first response hits the unique handle and
        // comes back 409, which tells the caller somebody else took the name they just created.
        const result = await withRequestIdempotency({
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
            const agent = await createAgent({
              ...body,
              ownerId: principal.user.id,
              actorId: principal.user.id,
              actorVia: principal.via,
              client: tx,
            });
            return { status: 201, body: serializeAgent(agent) };
          },
        });
        set.status = result.status;
        if (result.replayed) set.headers["idempotent-replayed"] = "true";
        return result.body;
      } catch (error) {
        if (error instanceof AgentLimitError) {
          set.status = 409;
          return agentLimitBody(error);
        }
        if (error instanceof HandleTakenError) {
          set.status = 409;
          return {
            error: translate("errors.handleTaken", "Handle is already taken"),
          };
        }
        if (
          error instanceof InvalidHandleError ||
          error instanceof InvalidTimezoneError
        ) {
          set.status = 422;
          return {
            error:
              error instanceof InvalidHandleError
                ? translate("errors.invalidHandle", "Invalid handle")
                : translate("errors.invalidTimezone", "Invalid timezone"),
          };
        }
        throw error;
      }
    },
    {
      requireSessionScope: "write",
      body: t.Object({
        handle: t.String({
          pattern: HANDLE_SCHEMA_PATTERN,
          minLength: 2,
          maxLength: HANDLE_MAX_LENGTH,
          description: docText(
            "openapi.principals.createAnAgent.handle",
            "Converted to lowercase and must be unique regardless of case.",
          ),
        }),
        name: t.String({ minLength: 1, maxLength: NAME_MAX_LENGTH }),
        timezone: t.Optional(
          t.String({
            minLength: 1,
            maxLength: 64,
            description: docText(
              "openapi.principals.createAnAgent.timezone",
              "IANA time zone name. Defaults to `America/Sao_Paulo`.",
            ),
          }),
        ),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.principals.createAnAgent.summary",
            "Create an agent",
          ),
          docText(
            "openapi.principals.createAnAgent.description",
            "Creates an agent owned by the caller that can see the same resources as the caller.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.principals.theNewAgent",
              "The newly created agent with `kind: AGENT`.",
            ),
            AgentSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: { ...errors(401, 403, 422, 503), 409: AgentLimitErrorResponse },
    },
  )
  .patch(
    "/agents/:id",
    async ({ params, body, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      try {
        const id = parseId(params.id);
        const agent =
          id === null
            ? null
            : await updateAgent(id, principal.user.id, body, {
                id: principal.user.id,
                via: principal.via,
              });
        if (!agent) {
          set.status = 404;
          return agentNotFound();
        }
        return serializeAgent(agent);
      } catch (error) {
        if (error instanceof AgentLimitError) {
          set.status = 409;
          return agentLimitBody(error);
        }
        if (error instanceof InvalidTimezoneError) {
          set.status = 422;
          return {
            error: translate("errors.invalidTimezone", "Invalid timezone"),
          };
        }
        throw error;
      }
    },
    {
      requireSessionScope: "write",
      params: AgentIdParam,
      body: t.Object({
        name: t.Optional(
          t.String({ minLength: 1, maxLength: NAME_MAX_LENGTH }),
        ),
        timezone: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
        deactivated: t.Optional(t.Boolean()),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.principals.updateOneOfMyAgents.summary",
            "Update one of my agents",
          ),
          docText(
            "openapi.principals.updateOneOfMyAgents.description",
            "Partial: omitted fields are untouched. `deactivated: true` makes every key of the agent answer 401 without revoking or deleting them; `false` restores them, held to the same limit per person as a creation (409 `agent_limit`). Someone else's agent is a 404.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.principals.theUpdatedAgent", "The updated agent."),
            AgentSchema,
          ),
        }),
      },
      response: {
        ...errors(401, 403, 404, 422, 503),
        409: AgentLimitErrorResponse,
      },
    },
  )
  .get(
    "/agents/:id/api-keys",
    async ({ params, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      const agent = await findOwnedAgent(principal.user.id, params.id);
      if (!agent) {
        set.status = 404;
        return agentNotFound();
      }
      return {
        data: (await listApiKeys(agent.id, principal.orgId)).map(
          serializeApiKey,
        ),
      };
    },
    {
      requireSessionScope: "read",
      params: AgentIdParam,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.principals.listTheApiKeysOfOne.summary",
            "List the API keys of one of my agents",
          ),
          docText(
            "openapi.principals.listTheApiKeysOfOne.description",
            "Never carries tokens. Revoked keys are included, with `revokedAt`. Someone else's agent is a 404.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.principals.theAgentSKeys", "The agent's keys."),
            listSchema(ApiKeySchema),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/agents/:id/api-keys",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const agent = await findOwnedAgent(principal.user.id, params.id);
      if (!agent) {
        set.status = 404;
        return agentNotFound();
      }
      // NOTE: The key never reaches past the person: `admin` needs an owner or admin of the
      // organization (fazer-ai/projects#646), which the browser
      // session carries as the `admin` scope. Checked against the caller as they are NOW, outside
      // the ledger, so a demoted admin replaying an old request is still refused.
      const scopes = uniqueScopes(body.scopes);
      if (!scopes.every((scope) => principal.scopes.includes(scope))) {
        set.status = 403;
        return {
          error: translate(
            "errors.scopeNotHeld",
            "Cannot grant a scope you do not hold",
          ),
        };
      }
      // NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). A key for the instance
      // operator's MCP tools is the operator's alone, for their own agent (`findOwnedAgent` above), and
      // an `admin` key, so it expires within 7 days. No other key reaches those tools.
      if (body.instanceOperator === true) {
        if (principal.user.role !== "ADMIN") {
          set.status = 403;
          return {
            error: translate(
              "errors.instanceOperatorKeyForbidden",
              "Only the instance operator can create a key for the operator's tools",
            ),
          };
        }
        if (!scopes.includes("admin")) {
          set.status = 422;
          return {
            error: translate(
              "errors.instanceOperatorKeyNeedsAdmin",
              "A key for the operator's tools needs the admin scope",
            ),
          };
        }
      }
      // NOTE: Same ledger as every other write: without it, a caller that retries after a lost
      // response mints a second live credential instead of recovering the one already minted.
      const result = await withRequestIdempotency({
        principalUserId: principal.user.id,
        orgId: principal.orgId,
        actorKeyId: principal.keyId,
        actorOAuthClientId: principal.oauthClientId ?? null,
        method: request.method,
        path: new URL(request.url).pathname,
        idempotencyKey: headers["idempotency-key"] ?? null,
        body,
        translate,
        // NOTE: The return type is spelled out because the 422 and the created key would otherwise
        // infer as the first branch alone. The expiry is checked INSIDE `run`, against the clock:
        // a retry arriving after the original `expiresAt` has passed is still the same request, and
        // it must replay the 201 it never saw rather than fail a caller whose key already exists.
        run: async (
          tx,
        ): Promise<{
          status: number;
          body:
            | { error: string }
            | { id: string; prefix: string; token: string };
        }> => {
          const expiry = resolveKeyExpiry(body.expiresAt, scopes);
          if (!expiry.ok) {
            return {
              status: 422,
              body: {
                error:
                  expiry.reason === "past"
                    ? translate(
                        "errors.expiresAtInPast",
                        "expiresAt must be in the future",
                      )
                    : expiry.reason === "admin_needs_expiry"
                      ? translate(
                          "errors.adminKeyNeedsExpiry",
                          "An admin key must have an expiresAt",
                        )
                      : translate(
                          "errors.adminKeyTooLong",
                          "An admin key expires in 7 days at most",
                        ),
              },
            };
          }
          await holdIssuingSession(tx, {
            ownerId: principal.user.id,
            agentId: agent.id,
            sessionPwd: principal.sessionPwd ?? null,
          });
          const key = await createApiKey({
            userId: agent.id,
            orgId: principal.orgId,
            createdByUserId: principal.user.id,
            name: body.name.trim(),
            scopes,
            expiresAt: expiry.expiresAt,
            instanceOperator: body.instanceOperator === true,
            // NOTE: The activity lands on the AGENT (whose key it is) with the owner as the actor
            // (who minted it). Two different questions, two different columns.
            actorId: principal.user.id,
            actorVia: principal.via,
            client: tx,
          });
          return {
            status: 201,
            body: {
              id: key.id.toString(),
              prefix: key.prefix,
              token: key.token,
            },
          };
        },
      });
      set.status = result.status;
      // NOTE: The only response that ever carries the token; no cache may keep it. Set on the
      // replay too, which carries the same token.
      set.headers["cache-control"] = "no-store";
      if (result.replayed) set.headers["idempotent-replayed"] = "true";
      return result.body;
    },
    {
      requireSessionScope: "write",
      params: AgentIdParam,
      body: ApiKeyCreateBody,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.principals.createAnApiKeyForOne.summary",
            "Create an API key for one of my agents",
          ),
          docText(
            "openapi.principals.createAnApiKeyForOne.description",
            "Creates an API key that authenticates as the agent. Save the token from the creation response.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.principals.theNewKeyWithIts",
              "The new key, with its token.",
            ),
            ApiKeyCreated,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: errors(401, 403, 404, 409, 422, 503),
    },
  )
  .delete(
    "/agents/:id/api-keys/:keyId",
    async ({ params, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      const agent = await findOwnedAgent(principal.user.id, params.id);
      if (!agent) {
        set.status = 404;
        return agentNotFound();
      }
      const keyId = parseId(params.keyId);
      const result = keyId
        ? await revokeApiKey({
            userId: agent.id,
            keyId,
            orgId: principal.orgId,
            actorId: principal.user.id,
            actorVia: principal.via,
          })
        : "not_found";
      if (result === "not_found") {
        set.status = 404;
        return apiKeyNotFound();
      }
      return { success: true };
    },
    {
      requireSessionScope: "write",
      params: t.Object({
        id: t.String({ pattern: ID_PATTERN }),
        keyId: ApiKeyIdParam,
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.principals.revokeAnApiKeyOfOne.summary",
            "Revoke an API key of one of my agents",
          ),
          docText(
            "openapi.principals.revokeAnApiKeyOfOne.description",
            "Revokes an API key belonging to one of the caller's agents. A key that has already been revoked stays revoked.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.theKeyIsRevoked",
              "The key is revoked.",
            ),
            SuccessSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  );

// NOTE: The organization admin's oversight of its members' agents and keys (fazer-ai/projects#80,
// scoped to the organization by #646): read them, and revoke any of those keys. Creating agents or
// keys for someone else is gone on purpose: a person's agents are their own. Web session holding
// `admin`, which is an owner or admin of the organization; the instance operator, by `users.role`
// alone, reaches none of it.
export const adminAgentsController = new Elysia({
  prefix: "/v1/admin",
  tags: ["Admin"],
})
  .use(authPlugin)
  .get(
    "/agents",
    async ({ query, requirePrincipal }) => {
      const { items, ...page } = await listAgentsForOversight(
        (await requirePrincipal()).orgId,
        { page: query.page, pageSize: query.pageSize },
      );
      return {
        data: items.map(serializeOversightAgent),
        ...page,
        liveAt: page.liveAt.toISOString(),
        nextAdminExpiry: page.nextAdminExpiry?.toISOString() ?? null,
      };
    },
    {
      requireSessionScope: "admin",
      query: t.Object({ ...PAGE_QUERY }),
      detail: {
        ...pageQueryDocs(ADMIN_AGENTS_PAGE_SIZE),
        ...sessionDoc(
          docText(
            "openapi.principals.overseeTheOrganizationSAgentsAnd.summary",
            "Oversee the organization's agents and keys",
          ),
          docText(
            "openapi.principals.overseeTheOrganizationSAgentsAnd.description",
            "Lists agents owned by organization members, including deactivated agents and revoked keys, ordered by owner, then default agent first, then handle. The count of active `admin` keys covers the whole organization. Requires a web session for an organization owner or admin.",
          ),
        ),
        // NOTE: fazer-ai/projects#985 and #997. The 200 with its schema beside `response`, which would
        // replace `detail.responses` wholesale (see `successResponses`).
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.everyAgentWithOwnerAnd",
              "A page of agents, each with its owner and keys in the organization. Use `liveAt` as the cutoff when checking expiry against the returned count of active `admin` keys. `nextAdminExpiry` is the earliest expiry among those keys, or null if there is none.",
            ),
            OversightPageSchema,
          ),
        }),
      },
      response: pagedErrors([401, 403, 422, 503]),
    },
  )
  .delete(
    "/api-keys/:keyId",
    async ({ params, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      const keyId = parseId(params.keyId);
      const holder =
        keyId === null ? null : await findApiKeyHolder(keyId, principal.orgId);
      if (keyId === null || holder === null) {
        set.status = 404;
        return apiKeyNotFound();
      }
      await revokeApiKey({
        userId: holder,
        keyId,
        orgId: principal.orgId,
        actorId: principal.user.id,
        actorVia: principal.via,
      });
      return { success: true };
    },
    {
      requireSessionScope: "admin",
      params: t.Object({ keyId: ApiKeyIdParam }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.principals.revokeAnyApiKeyOfThe.summary",
            "Revoke any API key of the organization",
          ),
          docText(
            "openapi.principals.revokeAnyApiKeyOfThe.description",
            "Revokes an API key for any member's agent in the organization. Requires a web session of an organization owner or admin. The activity is recorded on the agent with the caller as actor.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.theKeyIsRevoked",
              "The key is revoked.",
            ),
            SuccessSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  );
