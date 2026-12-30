import { Elysia, t } from "elysia";
import { ScopeSchema } from "@/api/features/core/api-keys/api-keys.http";
import {
  McpClientSchema,
  McpConnectionsSchema,
} from "@/api/features/mcp/mcp-admin.schemas";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import {
  docText,
  errors,
  jsonResponse,
  pagedErrors,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { PAGE_QUERY, pageQueryDocs } from "@/api/lib/page-query";
import prisma from "@/api/lib/prisma";
import { count, SuccessSchema } from "@/api/lib/response-schemas";
import config from "@/config";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { organizationRoleOf } from "@/shared/organizations";
import {
  MCP_CLIENTS_PAGE_SIZE,
  MCP_TOKENS_PAGE_SIZE,
  PAGE_SIZE_MAX,
} from "@/shared/page-limits";
import {
  createClient,
  deleteClient,
  disconnectClient,
  listActiveTokens,
  listClients,
  listMyConnections,
  McpServiceError,
  revokeTokenById,
  updateClient,
} from "./mcp.service";
import { McpClientsPageSchema, McpTokensPageSchema } from "./mcp-admin.schemas";
import { mcpResourceId } from "./oauth/metadata";
import { grantableScopesFor } from "./oauth/scopes";

// NOTE: fazer-ai/projects#190. The person's side of MCP sign-in: how to connect, and the apps their
// agents are connected to. Web session only, like the agents and their keys
// (`requireSessionScope`): an agent's credential cannot see or cut its own connections.
export const mcpMeController = new Elysia({
  prefix: "/mcp/me",
  tags: ["MCP"],
})
  .use(authPlugin)
  .get(
    "/info",
    async ({ requirePrincipal }) => {
      const principal = await requirePrincipal();
      return {
        url: mcpResourceId(),
        scopes: grantableScopesFor(
          await organizationRoleOf(prisma, principal.orgId, principal.user.id),
        ),
        dcrEnabled: config.mcp.dcrEnabled,
      };
    },
    {
      requireSessionScope: "read",
      detail: {
        ...sessionDoc(
          docText(
            "openapi.mcp.howToConnectAnMcpClient.summary",
            "How to connect an MCP client",
          ),
          docText(
            "openapi.mcp.howToConnectAnMcpClient.description",
            "The MCP server URL, the scopes this person can grant their agents, and whether clients can register themselves.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcpConnections.success.info",
              "What a client needs to connect. `dcrEnabled` says whether it can register itself.",
            ),
            t.Object({
              url: t.String(),
              scopes: t.Array(ScopeSchema),
              dcrEnabled: t.Boolean(),
            }),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .get(
    "/connections",
    async ({ requirePrincipal }) => {
      const principal = await requirePrincipal();
      return { connections: await listMyConnections(principal.user.id) };
    },
    {
      requireSessionScope: "read",
      detail: {
        ...sessionDoc(
          docText(
            "openapi.mcp.listMyConnectedMcpApps.summary",
            "List my connected MCP apps",
          ),
          docText(
            "openapi.mcp.listMyConnectedMcpApps.description",
            "Every client one of the caller's agents is connected to (an approval or a live grant), with the agent, the scopes and how many live access tokens the pair holds, most recent first.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcpConnections.success.connections",
              "The connected apps, most recent first.",
            ),
            McpConnectionsSchema,
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .delete(
    "/connections/:agentId/:clientId",
    async ({ requirePrincipal, params, status }) => {
      const principal = await requirePrincipal();
      const agentId = parseId(params.agentId);
      const result =
        agentId === null
          ? null
          : await disconnectClient(principal.user.id, agentId, params.clientId);
      if (!result) {
        return status(404, {
          error: translate("errors.agentNotFound", "Agent not found"),
        });
      }
      return result;
    },
    {
      requireSessionScope: "write",
      params: t.Object({
        agentId: t.String({ pattern: ID_PATTERN }),
        clientId: t.String({ minLength: 1, maxLength: 200 }),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.mcp.disconnectAnMcpAppFromOne.summary",
            "Disconnect an MCP app from one of my agents",
          ),
          docText(
            "openapi.mcp.disconnectAnMcpAppFromOne.description",
            "Forgets the agent's approval for the client and revokes every code, access and refresh token the pair holds, at once. Idempotent; the same client connected to another agent is untouched. 404 when the agent is not one of the caller's.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcpConnections.success.disconnected",
              "How many tokens were revoked, and whether an approval was removed.",
            ),
            t.Object({
              accessTokens: count,
              refreshTokens: count,
              removedApproval: t.Boolean(),
            }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  );

// NOTE: A service refusal becomes its status with the service's (already translated) message;
// anything else is a real failure for onError.
async function serviceCall<T>(
  fn: () => Promise<T>,
): Promise<T | McpServiceError> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof McpServiceError) return error;
    throw error;
  }
}

const clientIdParam = t.Object({
  clientId: t.String({ minLength: 1, maxLength: 200 }),
});

// NOTE: Instance-wide management, for the instance operator (`requireOperator`: a browser session of
// a `users.role = ADMIN`, fazer-ai/projects#646): the registered clients (mark one trusted,
// pre-register one when self-registration is off, delete one to cut it off for everyone) and the
// live tokens, of every organization. An organization's owner, who holds `admin` there, reaches none
// of it.
// NOTE: fazer-ai/projects#985. The longest client id the tokens' filter takes.
const CLIENT_ID_MAX_LENGTH = 200;

export const mcpAdminController = new Elysia({
  prefix: "/mcp/admin",
  tags: ["MCP"],
})
  .use(authPlugin)
  .get(
    "/clients",
    async ({ query }) => {
      const { items, ...page } = await listClients({
        page: query.page,
        pageSize: query.pageSize,
      });
      return { clients: items, ...page };
    },
    {
      requireOperator: true,
      query: t.Object({ ...PAGE_QUERY }),
      detail: {
        ...pageQueryDocs(MCP_CLIENTS_PAGE_SIZE),
        ...sessionDoc(
          docText("openapi.mcp.listMcpClients.summary", "List MCP clients"),
          docText(
            "openapi.mcp.listMcpClients.description",
            "Lists registered MCP clients by page, newest first. To look up active access tokens for a listed client, pass its `clientId` to `GET /tokens`.",
          ),
        ),
        // NOTE: fazer-ai/projects#985 and #997. The 200 with its schema beside `response`, which would
        // replace `detail.responses` wholesale (see `successResponses`).
        ...successResponses({
          200: jsonResponse(
            docText("openapi.mcp.aPageOfMcpClients", "A page of MCP clients."),
            McpClientsPageSchema,
          ),
        }),
      },
      response: pagedErrors([401, 403, 422, 503]),
    },
  )
  .post(
    "/clients",
    async ({ body, status }) => {
      const client = await serviceCall(() => createClient(body));
      if (client instanceof McpServiceError) {
        return status(400, { error: client.message });
      }
      return { client };
    },
    {
      requireOperator: true,
      body: t.Object({
        name: t.String({ maxLength: 200 }),
        redirectUris: t.Array(t.String({ maxLength: 2000 }), {
          minItems: 1,
          maxItems: 10,
        }),
        firstParty: t.Optional(t.Boolean()),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.mcp.registerAnMcpClientByHand.summary",
            "Register an MCP client",
          ),
          docText(
            "openapi.mcp.registerAnMcpClientByHand.description",
            "For a client that cannot register itself, or when MCP_DCR_ENABLED=false. Redirect URIs are matched exactly at sign-in.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcpConnections.success.clientCreated",
              "The new client.",
            ),
            t.Object({ client: McpClientSchema }),
          ),
        }),
      },
      response: errors(400, 401, 403, 503),
    },
  )
  .patch(
    "/clients/:clientId",
    async ({ params, body, status }) => {
      const client = await serviceCall(() =>
        updateClient(params.clientId, body),
      );
      if (client instanceof McpServiceError) {
        return status(client.status, { error: client.message });
      }
      return { client };
    },
    {
      requireOperator: true,
      params: clientIdParam,
      body: t.Object({
        name: t.Optional(t.String({ maxLength: 200 })),
        redirectUris: t.Optional(
          t.Array(t.String({ maxLength: 2000 }), {
            minItems: 1,
            maxItems: 10,
          }),
        ),
        firstParty: t.Optional(t.Boolean()),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.mcp.updateAnMcpClient.summary",
            "Update an MCP client",
          ),
          docText(
            "openapi.mcp.updateAnMcpClient.description",
            "`firstParty: true` marks it trusted: a person with exactly one agent approved for it connects again without the consent screen, for the scopes already approved.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcpConnections.success.clientUpdated",
              "The client after the change.",
            ),
            t.Object({ client: McpClientSchema }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 503),
    },
  )
  .delete(
    "/clients/:clientId",
    async ({ params, status }) => {
      const result = await serviceCall(() => deleteClient(params.clientId));
      if (result instanceof McpServiceError) {
        return status(404, { error: result.message });
      }
      return { success: true };
    },
    {
      requireOperator: true,
      params: clientIdParam,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.mcp.deleteAnMcpClient.summary",
            "Delete an MCP client",
          ),
          docText(
            "openapi.mcp.deleteAnMcpClient.description",
            "Removes the client with every approval and token issued under it, for every agent. A self-registered client can register again; its people then approve it again.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcpConnections.success.clientDeleted",
              "The client was deleted.",
            ),
            SuccessSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/tokens",
    async ({ query, status }) => {
      // NOTE: `ArrayQuery` also splits a value on commas, so the ceiling is checked here, on every id it
      // decoded, however they were written, with one answer for all (Codex r34 and r35 on #996).
      if (query.clientId && query.clientId.length > PAGE_SIZE_MAX)
        return status(422, {
          error: translate(
            "errors.tooManyClientIds",
            "At most {{max}} clients at a time",
            { max: PAGE_SIZE_MAX },
          ),
          code: "too_many_client_ids",
          max: PAGE_SIZE_MAX,
        });
      if (
        query.clientId?.some(
          // NOTE: a NUL is no text PostgreSQL can hold: a 422, never a database error (Codex r39).
          (id) =>
            id.length === 0 ||
            id.length > CLIENT_ID_MAX_LENGTH ||
            id.includes("\0"),
        )
      )
        return status(422, {
          error: translate(
            "errors.invalidClientId",
            "Each clientId has 1 to {{max}} characters, none of them a NUL",
            { max: CLIENT_ID_MAX_LENGTH },
          ),
          code: "invalid_client_id",
          max: CLIENT_ID_MAX_LENGTH,
        });
      const { items, ...page } = await listActiveTokens({
        page: query.page,
        pageSize: query.pageSize,
        clientIds: query.clientId && [...new Set(query.clientId)],
      });
      return { tokens: items, ...page };
    },
    {
      requireOperator: true,
      query: t.Object({
        ...PAGE_QUERY,
        clientId: t.Optional(
          // NOTE: no length on the item: `ArrayQuery` would apply it to a value with commas before it
          // splits it, so the length of each id is checked on the decoded ids (Codex r36 on #996).
          t.ArrayQuery(t.String(), {
            description: docText(
              "openapi.mcp.listLiveMcpTokens.clientId",
              "Only the tokens of these clients (repeat it for each, or separate them with commas, at most {{max}}, more is a 422 `too_many_client_ids` that names the ceiling in `max`; each id has 1 to {{idMax}} characters, a longer one is a 422 `invalid_client_id`), as the Admin page asks for the clients it shows.",
              { max: PAGE_SIZE_MAX, idMax: CLIENT_ID_MAX_LENGTH },
            ),
          }),
        ),
      }),
      detail: {
        ...pageQueryDocs(MCP_TOKENS_PAGE_SIZE),
        ...sessionDoc(
          docText(
            "openapi.mcp.listLiveMcpTokens.summary",
            "List live MCP tokens",
          ),
          docText(
            "openapi.mcp.listLiveMcpTokens.description",
            "Lists active MCP access tokens by page, newest first, with the agent and its owner for each token.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcp.aPageOfLiveMcpTokens",
              "A page of live MCP tokens.",
            ),
            McpTokensPageSchema,
          ),
        }),
      },
      // NOTE: the handler's own 422s (`too_many_client_ids`, `invalid_client_id`) are checked against
      // this schema, so their codes are in it, or `code` and `max` would be stripped (fazer-ai/projects#997).
      response: pagedErrors(
        [401, 403, 422, 503],
        ["page_size_too_large", "too_many_client_ids", "invalid_client_id"],
      ),
    },
  )
  .delete(
    "/tokens/:id",
    async ({ params, status }) => {
      const id = parseId(params.id);
      const result =
        id === null
          ? new McpServiceError(
              404,
              translate("errors.mcpTokenNotFound", "MCP token not found"),
            )
          : await serviceCall(() => revokeTokenById(id));
      if (result instanceof McpServiceError) {
        return status(404, { error: result.message });
      }
      return result;
    },
    {
      requireOperator: true,
      params: t.Object({ id: t.String({ pattern: ID_PATTERN }) }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.mcp.revokeAnMcpToken.summary",
            "Revoke an MCP token",
          ),
          docText(
            "openapi.mcp.revokeAnMcpToken.description",
            "Revokes the token and every other code, access and refresh token the same agent holds for the same client, since revoking one alone would be undone by the next refresh.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.mcpConnections.success.tokenRevoked",
              "How many tokens were revoked.",
            ),
            t.Object({ accessTokens: count, refreshTokens: count }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  );
