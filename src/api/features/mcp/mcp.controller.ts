import { readRequestBody } from "@modelcontextprotocol/sdk/server/requestBody.js";
import { Elysia } from "elysia";
import { recordPrincipalAccess } from "@/api/features/core/access-records/access-records";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import { resolveMcpPrincipal } from "@/api/features/mcp/mcp.auth";
import { mcpMaxRequestBodySize } from "@/api/features/mcp/mcp.limits";
import {
  budgetToolError,
  handleMcpRequest,
} from "@/api/features/mcp/mcp.server";
import {
  originOf,
  protectedResourceMetadataUrl,
} from "@/api/features/mcp/oauth/metadata";
import { organizationRulesFor } from "@/api/features/organizations/agent-instructions.service";
import {
  budgetRefusalBody,
  setBudgetRefusalHeaders,
} from "@/api/features/usage/budget-request";
import { chargePersonRequest } from "@/api/features/usage/request-budget";
import { track } from "@/api/lib/background";
import { translate } from "@/api/lib/i18n";

function methodOf(envelope: unknown): unknown {
  return typeof envelope === "object" && envelope !== null
    ? (envelope as { method?: unknown }).method
    : undefined;
}

function isToolCall(envelope: unknown): boolean {
  return methodOf(envelope) === "tools/call";
}

// NOTE: The export's tools are outside the request budget, as `/api/v1/exports` is
// (docs/portability.md, section 8): a person at their limit still asks for and polls an export.
const BUDGET_EXEMPT_TOOLS = new Set([
  "export_start",
  "exports_list",
  "export_get",
  // NOTE: fazer-ai/projects#979, under `/api/v1/exports` too; the 24 hours between requests bound them.
  "personal_export_request_get",
  "personal_export_request_send",
  // NOTE: fazer-ai/projects#1033. Called by the clients' hooks after every tool call of a hooked
  // session and after a compaction, bookkeeping the person never asked for: charging them would
  // halve a busy agent's budget (docs/agent-sessions.md).
  "agent_session_touch",
  "agent_session_context",
  // NOTE: fazer-ai/projects#1238. Called on every message and after every bundled tool call.
  "agent_session_news",
]);

function isBudgetExemptCall(envelope: unknown): boolean {
  if (!isToolCall(envelope)) return false;
  const name = (envelope as { params?: { name?: unknown } }).params?.name;
  return typeof name === "string" && BUDGET_EXEMPT_TOOLS.has(name);
}

// NOTE: The SDK's Streamable HTTP transport accepts a JSON-RPC batch (a top-level array) and runs
// every message in it, up to its own cap. `apiKeyRateLimitMiddleware` (src/app.ts) charges the
// enclosing HTTP request, not each message inside it, so an unrejected batch turns one budget unit
// into dozens of tool calls, some of them writes. Nothing in this app's contract (docs/mcp.md) asks
// for batching, so a batch is refused outright rather than charged for real: peeked from a CLONED
// body so the original request still reaches the transport unread (see the NOTE below).
//
// The peek reuses the transport's OWN bound reader (`readRequestBody`, the same one
// `handleMcpRequest` hits next) with the transport's own bound (`mcpMaxRequestBodySize`), rather
// than `Request#json()`: that method buffers and parses the WHOLE body before this function can say
// no, defeating the cap a plain oversized or streamed body is supposed to hit. A body already over the limit is
// left alone here (`tooLarge` reads as "not a batch"): the untouched original still reaches the
// transport, which answers its own 413 from a fresh, equally bound read of the pristine stream.
// The answer is the parsed envelope, or null for a body over the limit or not JSON (the transport
// answers those); the batch check and the budget's refusal (fazer-ai/projects#697) both read it.
async function peekEnvelope(request: Request): Promise<unknown> {
  const body = await readRequestBody(request.clone(), mcpMaxRequestBodySize());
  if (body.tooLarge) return null;
  try {
    return JSON.parse(body.text);
  } catch {
    // NOTE: Malformed JSON is not this check's job; the transport reports its own parse error.
    return null;
  }
}

const methodNotAllowed = ({
  set,
}: {
  set: { status?: number | string; headers: Record<string, unknown> };
}) => {
  set.status = 405;
  set.headers.allow = "POST";
  return {
    error: translate(
      "errors.mcpMethodNotAllowed",
      "Method not allowed: this MCP endpoint only accepts POST",
    ),
  };
};

// NOTE: `hide` on every route: the MCP transport is not part of the REST surface, and the committed
// openapi.json must not change because of it.
export const mcpController = new Elysia({ prefix: "/mcp" })
  .post(
    "",
    async ({ request, set, server }) => {
      // NOTE: fazer-ai/projects#820. The access record of the Marco Civil, once per credential and IP
      // in the hour, never awaited and never failing the call; written before a suspension refuses the
      // credential (fazer-ai/projects#887).
      const principal = await resolveMcpPrincipal(request, (resolved) =>
        track(recordPrincipalAccess(resolved, request, server)),
      );
      if (!principal) {
        set.status = 401;
        // NOTE: The RFC 9728 pointer is how an MCP client discovers where to sign in
        // (fazer-ai/projects#190). A client configured with an API key header never follows it:
        // Claude Code disables its OAuth fallback when `headers.Authorization` is set, so a bad
        // key still surfaces as the 401 it is.
        set.headers["www-authenticate"] =
          `Bearer realm="projects", resource_metadata="${protectedResourceMetadataUrl("MCP", originOf(request))}"`;
        return { error: translate("errors.unauthorized", "Unauthorized") };
      }
      const envelope = await peekEnvelope(request);
      if (Array.isArray(envelope)) {
        set.status = 400;
        return {
          error: translate(
            "errors.mcpBatchNotSupported",
            "Batched JSON-RPC calls are not supported; send one call per request",
          ),
        };
      }
      // NOTE: fazer-ai/projects#804 (docs/saas.md, section 4.4). Every call counts against the budget
      // of the person who owns the calling agent (`visibilityUserIdOf`), in its organization. Over it, a tool call is answered as a tool error with the same
      // sentence and the seconds, since an MCP client hands the model the result and not the HTTP
      // headers; anything else (initialize, tools/list) gets the REST 429, which a client's transport
      // reports as it is.
      if (isBudgetExemptCall(envelope))
        return handleMcpRequest(request, principal);
      const budget = await chargePersonRequest(
        principal.orgId,
        visibilityUserIdOf(principal),
      );
      if (budget.counted && budget.refused) {
        if (isToolCall(envelope)) {
          return handleMcpRequest(request, principal, budgetToolError(budget));
        }
        set.status = 429;
        setBudgetRefusalHeaders(set.headers, budget);
        return budgetRefusalBody(budget);
      }
      // NOTE: `request` goes to the transport UNREAD, which is why the route declares `parse:
      // "none"`: a parsed body is a consumed stream, and the SDK would see an empty envelope.
      // `peekEnvelope` only ever reads a CLONE, so this is still the pristine, unread original.
      // NOTE: fazer-ai/projects#1345. Only `initialize` answers with the instructions, so no other call
      // reads the organization's rules.
      return handleMcpRequest(
        request,
        principal,
        undefined,
        methodOf(envelope) === "initialize"
          ? await organizationRulesFor(principal)
          : null,
      );
    },
    { parse: "none", detail: { hide: true } },
  )
  // NOTE: Stateless and tools-only, so the optional server-to-client SSE stream (GET) and session
  // teardown (DELETE) are not offered. Declared anyway: without them a probing client falls
  // through to the `/api/*` 404 guard and may retry in a loop, where a 405 with `Allow: POST`
  // tells it to stop.
  .get("", methodNotAllowed, { detail: { hide: true } })
  .delete("", methodNotAllowed, { detail: { hide: true } });
