import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { type TObject, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { mcpMaxRequestBodySize } from "@/api/features/mcp/mcp.limits";
import { MCP_REFUSALS, MCP_TOOLS } from "@/api/features/mcp/mcp.tools";
import { MCP_PATH } from "@/api/features/mcp/oauth/metadata";
import {
  type McpErrorCode,
  type McpRefusal,
  type McpTool,
  McpToolError,
} from "@/api/features/mcp/tools/define";
import { publishTaskChange } from "@/api/features/realtime/realtime.service";
import {
  type ProjectChange,
  publishChange,
  viewerOf,
} from "@/api/features/tasks/projects/projects.service";
import {
  hideUnreadableAgentSessions,
  type TaskChange,
} from "@/api/features/tasks/tasks/tasks.service";
import { budgetRefusalBody } from "@/api/features/usage/budget-request";
import { presentCommitted } from "@/api/lib/after-commit";
import type { Principal } from "@/api/lib/auth";
import { reportError } from "@/api/lib/error-reporting";
import {
  AccountGoneError,
  isCrossOrganizationRefusal,
  isTransientDatabaseError,
  ProEditionError,
  RequestOrganizationError,
} from "@/api/lib/errors";
import { translate } from "@/api/lib/i18n";
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  withRequestIdempotency,
} from "@/api/lib/idempotency";
import logger from "@/api/lib/logger";
import config from "@/config";

// NOTE: The third transport into the same services the REST API and the UI call, with no business
// logic of its own: it validates arguments, checks the scope, runs writes through the same
// idempotency ledger, and turns domain refusals into results a model can read.

// NOTE: What a client shows the model at `initialize`, before any tool is called: the only place a
// rule can arrive in time to shape the first call.
export const INSTRUCTIONS = [
  "fazer.ai projects: the team's projects and tasks. Humans and agents are both users. Every API key belongs to an agent, and every agent to a person: it sees exactly what that person sees, and what it writes is authored by the agent.",
  "Call whoami first. Its `organization.agentInstructions` holds this organization's own rules for agents: follow them. It also says who this key acts as, which scopes it holds (read, write, admin) and `today` in that user's timezone, which is what relative dates resolve against.",
  'Ids come back as strings; an id you send can be 123, "123" or "#123". People can be named by handle (`assigneeHandles: ["ana"]`) and labels by title. A task write returns `{ task, changed }`: the task now, as a list row, and only the fields the call moved (task_create returns `{ task }`, task_delete `{ task, deleted: true }`, task_restore `{ task, restored: true }`). Every other write returns `before` and `after` (or `created`). Pass `idempotencyKey` on a write you might retry: the same key replays the first result instead of writing twice.',
  "A refusal is a result with `isError: true` and `{ code, message }`: `forbidden` means this key lacks the scope, `confirmation_required` means the tool runs only with `confirm: true` (its `confirm` argument says what undoes it), `not_found` covers what does not exist and what this key may not see.",
  "In a description, a comment or a review note, cite a task of this organization as `#123` and a project as `##12`: the app draws each with its title. A link to another organization's task stays a link, since a number belongs to its organization. Never write an address of the app by hand. A task's own page is `/<slug>/t/<id>` on this server, with the `organization.slug` of whoami.",
].join("\n\n");

const IdempotencyKeyArg = Type.Optional(
  Type.String({
    minLength: 1,
    maxLength: IDEMPOTENCY_KEY_MAX_LENGTH,
    description:
      "Any string you choose, unique per intended write. Retrying with the same key and the same arguments replays the first result instead of writing again; the same key with different arguments is refused.",
  }),
);

const confirmArg = (undo: string) =>
  Type.Optional(
    Type.Boolean({
      description: `Must be true; without it nothing runs. ${undo}`,
    }),
  );

// NOTE: The published and validated arguments: the tool's own plus the ones the runner owns.
// `additionalProperties: false` so a misspelled argument is refused by name instead of silently
// ignored, which for a partial update would be a write that did less than the caller believes.
const schemas = new WeakMap<McpTool, TObject>();
function argumentsSchemaOf(tool: McpTool): TObject {
  let schema = schemas.get(tool);
  if (!schema) {
    schema = Type.Object(
      {
        ...tool.input.properties,
        ...(tool.mode === "write" ? { idempotencyKey: IdempotencyKeyArg } : {}),
        ...(tool.requiresConfirm
          ? { confirm: confirmArg(tool.requiresConfirm.undo) }
          : {}),
      },
      { additionalProperties: tool.acceptsUnknownArguments === true },
    );
    schemas.set(tool, schema);
  }
  return schema;
}

// NOTE: A tool whose fixed scope is `admin` is not even listed for a key without it
// (fazer-ai/projects#80): a model that is shown an admin tool will try it. Calling one anyway still
// answers `forbidden`. Tools of the other scopes stay listed, so a read-only key learns from the
// refusal what it would need.
// NOTE: fazer-ai/projects#887. An operator's tool is listed only for a credential that reaches them
// (`operator`, `reachesOperatorTools`).
export function visibleTools(
  tools: readonly McpTool[],
  principal: Pick<Principal, "scopes">,
  operator = false,
): McpTool[] {
  return tools.filter(
    (tool) =>
      (tool.scope !== "admin" || principal.scopes.includes("admin")) &&
      (!tool.operatorOnly || operator) &&
      (tool.enabled?.() ?? true),
  );
}

// NOTE: fazer-ai/projects#887, #1372. Whether the credential reaches the instance operator's tools: an API
// key minted for them, or an OAuth grant whose person turned them on in the consent screen, both with
// `admin` and only while the agent's owner is still the instance operator, which resolving the
// credential re-reads on every call. Every other credential keeps its organization's reach alone, the
// operator's own included. Nothing is read here, so neither `tools/list` nor `callTool` gains a
// database failure of its own.
export function reachesOperatorTools(
  principal: Pick<Principal, "instanceOperator">,
): boolean {
  return principal.instanceOperator === true;
}

export function listTools(tools: readonly McpTool[]): Tool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    // NOTE: A round trip through JSON drops TypeBox's symbol-keyed metadata, so the client gets
    // plain JSON Schema and nothing else.
    inputSchema: JSON.parse(JSON.stringify(argumentsSchemaOf(tool))),
    // NOTE: `requiresConfirm` is this app's OWN gate on a handful of destructive writes, not the
    // MCP spec's `destructiveHint`: an update that replaces assignees/labels overwrites or removes
    // existing state without needing that gate, so asserting `false` for
    // every other write told a client several of them were safe to auto-approve when they are not.
    // Declared `true` only where confirmed; left out (never `false`) everywhere else, so a client
    // falls back to the spec's own conservative default instead of a wrong claim from us.
    // NOTE: fazer-ai/projects#654 (Codex r3 on #1015). `openWorldHint` is true for a tool that reaches
    // past this app (an email sent, a webhook called, a tracker read or written), false otherwise.
    annotations:
      tool.mode === "read" && !tool.writesAsRead
        ? { readOnlyHint: true, openWorldHint: tool.openWorld === true }
        : {
            readOnlyHint: false,
            ...(tool.requiresConfirm ? { destructiveHint: true } : {}),
            openWorldHint: tool.openWorld === true,
          },
  }));
}

// NOTE: Every id is a string on the wire (JSON has no bigint and a number loses digits past 2^53),
// and a Date is its ISO form, exactly as the REST responses serialize them. Applied to the first
// response too, so a replay (decrypted from the ledger) is byte for byte what the first call said.
function toJson(value: object): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(value, (_key, v) =>
      typeof v === "bigint" ? v.toString() : v,
    ),
  );
}

function successResult(
  data: Record<string, unknown>,
  replayed = false,
): CallToolResult {
  return {
    // NOTE: The spec asks a tool that returns structured content to repeat it as text, for clients
    // that only read `content`.
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
    ...(replayed ? { _meta: { idempotentReplayed: true } } : {}),
  };
}

function errorResult(
  code: McpErrorCode,
  message: string,
  extra?: Record<string, unknown>,
): CallToolResult {
  const payload = { ...extra, code, message };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

// NOTE: fazer-ai/projects#804 (docs/saas.md, section 4.4). The person's request budget is spent: the
// same sentence, seconds and hint as the REST 429's body, as a tool error the model reads.
export function budgetToolError(
  outcome: Parameters<typeof budgetRefusalBody>[0],
): CallToolResult {
  const { error, code, ...extra } = budgetRefusalBody(outcome);
  return errorResult(code, error, extra);
}

function forbidden(scope: string): CallToolResult {
  return errorResult(
    "forbidden",
    `${translate("errors.mcpScopeRequired", "This API key does not hold the scope this tool needs")}: ${scope}`,
  );
}

function describeInvalidArguments(schema: TObject, args: unknown): string {
  const problems = [...Value.Errors(schema, args)]
    .slice(0, 5)
    .map((error) => `${error.path || "/"}: ${error.message}`);
  return `${translate("errors.mcpInvalidArguments", "Invalid arguments")}: ${problems.join("; ")}`;
}

// NOTE: The REST status a domain answers with, as the code a skill branches on.
function codeOfStatus(status: number): McpErrorCode {
  switch (status) {
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 503:
      return "unavailable";
    default:
      return "unprocessable";
  }
}

export async function callTool(
  tools: readonly McpTool[],
  name: string,
  rawArgs: Record<string, unknown> | undefined,
  principal: Principal,
  refusals: readonly McpRefusal[] = MCP_REFUSALS,
): Promise<CallToolResult> {
  const tool = tools.find(
    (candidate) => candidate.name === name && (candidate.enabled?.() ?? true),
  );
  if (!tool) {
    return errorResult(
      "unknown_tool",
      `${translate("errors.mcpUnknownTool", "Unknown tool")}: ${name}`,
    );
  }
  // NOTE: fazer-ai/projects#887. An operator's tool, for anyone else, is refused before the arguments
  // are read. Before the scope, which every one of these tools has too (`admin`): naming only that one
  // would send the person to connect again with admin alone and be refused a second time.
  if (tool.operatorOnly && !reachesOperatorTools(principal)) {
    // NOTE: Codex r19 on #895. Says which credential it takes, since no scope grants it.
    return errorResult(
      "forbidden",
      translate(
        "errors.mcpOperatorKeyRequired",
        "Only the instance operator can use this tool. Connect again through OAuth and turn on the instance operator tools on the consent screen (if it does not appear, disconnect the app in Settings, Agents first), or use an admin API key of your agent created with the instance operator tools option.",
      ),
    );
  }
  // NOTE: A fixed scope is checked before the arguments, so a read-only key learns it cannot use a
  // write tool on its first attempt rather than after fixing arguments it could never send.
  if (
    typeof tool.scope === "string" &&
    !principal.scopes.includes(tool.scope)
  ) {
    return forbidden(tool.scope);
  }
  const args = rawArgs ?? {};
  const schema = argumentsSchemaOf(tool);
  if (!Value.Check(schema, args)) {
    return errorResult(
      "invalid_arguments",
      describeInvalidArguments(schema, args),
    );
  }
  const { idempotencyKey, confirm, ...ownArgs } = args;
  // NOTE: fazer-ai/projects#654, Codex r1 on #1015. A preview switch is the tool's own argument: it
  // reaches the handler and the ledger's hash, and a call without it never enters the ledger.
  const toolArgs =
    tool.previewSwitch && confirm !== undefined
      ? { ...ownArgs, confirm }
      : ownArgs;
  const previewing = tool.previewSwitch === true && confirm !== true;
  if (typeof tool.scope === "function") {
    const scope = tool.scope(toolArgs);
    if (scope !== null && !principal.scopes.includes(scope))
      return forbidden(scope);
  }
  if (tool.requiresConfirm && confirm !== true) {
    return errorResult(
      "confirmation_required",
      translate(
        "errors.mcpConfirmationRequired",
        "This tool runs only with confirm: true: call it again with confirm: true to proceed",
      ),
    );
  }

  try {
    const prepared = tool.prepare
      ? await tool.prepare(toolArgs, { principal })
      : undefined;
    if (tool.mode === "read" || previewing) {
      return successResult(
        toJson(
          await tool.handler(toolArgs, {
            principal,
            changes: [],
            projectChanges: [],
            afterCommit: [],
            prepared,
            staged: undefined,
          }),
        ),
      );
    }
    const changes: TaskChange[] = [];
    const projectChanges: ProjectChange[] = [];
    const afterCommit: Array<() => void> = [];
    let staged: unknown;
    const stage = tool.stage;
    // NOTE: The same ledger as the REST writes, keyed by principal: a key used for a REST call and
    // then for a different MCP call is the same key reused, and is refused as such. Method and path
    // name the tool, so two tools called with the same key never match each other's hash.
    const outcome = await withRequestIdempotency({
      principalUserId: principal.user.id,
      orgId: principal.orgId,
      actorKeyId: principal.keyId,
      actorOAuthClientId: principal.oauthClientId ?? null,
      method: "MCP",
      path: tool.name,
      instanceWide: tool.instanceWide,
      idempotencyKey:
        typeof idempotencyKey === "string" ? idempotencyKey : null,
      body: toolArgs,
      translate,
      outside: stage
        ? async () => {
            staged = await stage(toolArgs, { principal, prepared });
          }
        : undefined,
      run: async (client) => {
        changes.length = 0;
        projectChanges.length = 0;
        afterCommit.length = 0;
        return {
          status: 200,
          body: toJson(
            await tool.handler(toolArgs, {
              principal,
              client,
              changes,
              projectChanges,
              afterCommit,
              prepared,
              staged,
            }),
          ),
        };
      },
    });
    if (outcome.status !== 200) {
      return errorResult(
        outcome.status === 409 ? "conflict" : "unprocessable",
        (outcome.body as { error: string }).error,
      );
    }
    // NOTE: After the commit and only for the call that did the work, as `taskWrite` does: a
    // replay changed nothing, and announcing a write before its commit would announce one that
    // may still roll back.
    if (!outcome.replayed) {
      for (const change of changes) publishTaskChange(change);
      for (const change of projectChanges) publishChange(change);
      for (const announce of afterCommit) announce();
    }
    const recorded = outcome.body as Record<string, unknown>;
    const present = tool.present;
    const answer = present
      ? toJson(
          await presentCommitted<object>({
            replayed: outcome.replayed,
            reread: () => present(recorded, { principal, prepared }),
          }),
        )
      : recorded;
    hideUnreadableAgentSessions(viewerOf(principal), answer);
    return successResult(answer, outcome.replayed);
  } catch (error) {
    if (error instanceof McpToolError) {
      return errorResult(
        error.code,
        error.message,
        error.reason === undefined ? undefined : { reason: error.reason },
      );
    }
    for (const refusal of refusals) {
      const refused = refusal(error);
      if (!refused) continue;
      const rule = refused.extra?.code;
      // NOTE: a domain code that is also an MCP code (the storage quota's) names the refusal
      // better than its status, which another refusal shares.
      const code =
        rule === "storage_quota"
          ? "storage_quota"
          : (refused as { code?: string }).code === "undo_expired"
            ? "undo_expired"
            : codeOfStatus(refused.status);
      return errorResult(
        code,
        refused.error,
        // NOTE: fazer-ai/projects#727. The rule by name, which the MCP code would overwrite: `code` says
        // how to react, `reason` says to what.
        typeof rule === "string" && rule !== code
          ? { ...refused.extra, reason: rule }
          : refused.extra,
      );
    }
    if (error instanceof ProEditionError) {
      return errorResult(
        "pro_edition",
        translate("errors.proEdition", "Available in the Pro edition"),
      );
    }
    // NOTE: a suspension that committed after the key was resolved, read again under the organization's
    // lock by the write (Codex r30 on #982): the refusal the REST door answers, not an internal error.
    if (
      error instanceof RequestOrganizationError &&
      error.code === "organization_suspended"
    ) {
      return errorResult(
        "forbidden",
        translate(
          "errors.organizationSuspended",
          "This organization is suspended. Contact support for help.",
        ),
        { reason: "organization_suspended" },
      );
    }
    // NOTE: fazer-ai/projects#1675. The key's person erased after it was resolved, the 401 of the REST door.
    if (error instanceof AccountGoneError) {
      return errorResult(
        "forbidden",
        translate("errors.unauthorized", "Unauthorized"),
      );
    }
    // NOTE: the organization hidden by its purge after the key was resolved (Codex r31 on #982).
    if (
      error instanceof RequestOrganizationError &&
      error.code === "organization_not_found"
    ) {
      return errorResult(
        "not_found",
        translate("errors.organizationNotFound", "Organization not found"),
        { reason: "organization_not_found" },
      );
    }
    if (isCrossOrganizationRefusal(error)) {
      return errorResult(
        "not_found",
        translate(
          "errors.crossOrganization",
          "Something this request names does not exist",
        ),
      );
    }
    if (isTransientDatabaseError(error)) {
      logger.warn(
        { error, tool: tool.name, userId: principal.user.id.toString() },
        "MCP tool hit an unavailable database",
      );
      return errorResult(
        "unavailable",
        translate(
          "errors.mcpUnavailable",
          "The database is temporarily unavailable; retry shortly",
        ),
      );
    }
    // NOTE: Anything else is ours, and its message can carry a connection string or a row, so it
    // is logged here and reported without it.
    logger.error(
      { error, tool: tool.name, userId: principal.user.id.toString() },
      "MCP tool failed",
    );
    reportError(error, { route: MCP_PATH, tool: tool.name });
    return errorResult(
      "internal",
      translate(
        "errors.mcpToolFailed",
        "The tool failed on the server. This is not a bad argument; retrying the same call will likely fail the same way",
      ),
    );
  }
}

// NOTE: One server per request, bound to the principal that request authenticated, so nothing about
// one caller can leak into another's call.
export function buildMcpServer(
  principal: Principal,
  tools: readonly McpTool[] = MCP_TOOLS,
  refusal?: CallToolResult,
  // NOTE: fazer-ai/projects#1345. The rules of the principal's organization, after the product's
  // instructions.
  organizationRules: string | null = null,
): Server {
  const server = new Server(
    {
      name: config.packageInfo.name,
      title: "fazer.ai projects",
      version: config.packageInfo.version,
    },
    {
      capabilities: { tools: {} },
      instructions: organizationRules
        ? `${INSTRUCTIONS}\n\n${organizationRules}`
        : INSTRUCTIONS,
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: listTools(
      visibleTools(tools, principal, reachesOperatorTools(principal)),
    ),
  }));
  server.setRequestHandler(CallToolRequestSchema, (request) =>
    refusal
      ? refusal
      : callTool(
          tools,
          request.params.name,
          request.params.arguments,
          principal,
        ),
  );
  return server;
}

// NOTE: Stateless Streamable HTTP: no session id, a JSON response instead of an SSE stream, and a
// fresh transport per request. Nothing survives the request, which is what lets any replica answer
// any call.
// NOTE: `refusal` answers every tool call of the request without running it (the organization's
// spent request budget of the calling agent's person, fazer-ai/projects#804).
export async function handleMcpRequest(
  request: Request,
  principal: Principal,
  refusal?: CallToolResult,
  organizationRules: string | null = null,
): Promise<Response> {
  const server = buildMcpServer(
    principal,
    MCP_TOOLS,
    refusal,
    organizationRules,
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: mcpMaxRequestBodySize(),
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}
