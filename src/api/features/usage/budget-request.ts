import {
  bearerTokenOf,
  verifiedApiKeyForLimiter,
} from "@/api/features/core/api-keys/api-keys.request";
import {
  accessTokenBudgetOwner,
  isAccessTokenShape,
} from "@/api/features/mcp/oauth/tokens";
import { requestBudgetConfigured } from "@/api/features/plans/plans";
import {
  type BudgetOutcome,
  chargePersonRequest,
} from "@/api/features/usage/request-budget";
import { translate } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { isOrganizationSuspended } from "@/api/lib/organization-suspension";

// The request budget at the edge of a request (fazer-ai/projects#804, docs/saas.md, section 4.1):
// which requests count, which person they count against, and the 429.

// NOTE: the routes the budget never counts nor refuses under `/api/v1`: the export and its download
// (docs/portability.md, section 8: the export is outside the throttle). Health, auth, the OAuth
// endpoints and the billing webhooks are not under `/api/v1`, and only `/api/v1` and the MCP endpoint
// are counted at all.
const EXEMPT_PREFIXES = ["/api/v1/exports"];

function canonicalPath(request: Request): string {
  const { pathname } = new URL(request.url);
  return pathname.length > 1 && pathname.endsWith("/")
    ? pathname.slice(0, -1)
    : pathname;
}

// NOTE: a REST request the budget counts: under `/api/v1`, outside the exempt routes, carrying a
// Bearer credential. A browser session never counts (section 4.1).
export function isBudgetedRestRequest(request: Request): boolean {
  if (bearerTokenOf(request) === null) return false;
  const path = canonicalPath(request);
  if (!path.startsWith("/api/v1/")) return false;
  return !EXEMPT_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

// NOTE: whose budget the request's credential spends when it is live: its organization and the person
// who owns its agent. An API key's, from the same memoized verification the per-key limiter and the
// route use (so no second lookup), which refuses a key whose agent or owner is not live; an OAuth
// access token's for this resource, from one read with its agent and owner. Anything else is null and
// goes uncounted to the 401 its route answers. A lookup that fails is null too: the route's own
// resolution answers the 503.
export async function credentialBudgetOwner(
  request: Request,
  resource: "REST" | "MCP",
): Promise<{ orgId: bigint; personId: bigint } | null> {
  const token = bearerTokenOf(request);
  if (!token) return null;
  if (isAccessTokenShape(token)) {
    try {
      return await accessTokenBudgetOwner(token, resource);
    } catch (error) {
      logger.warn({ error }, "OAuth token lookup for the budget failed");
      return null;
    }
  }
  const verified = await verifiedApiKeyForLimiter(request);
  if (!verified) return null;
  return { orgId: verified.key.orgId, personId: verified.owner.id };
}

type Refused = Extract<BudgetOutcome, { refused: true }>;

// NOTE: what an agent needs to back off by itself (section 4.4), on REST and in the MCP tool error.
export function budgetRefusalBody(outcome: Refused) {
  return {
    error: translate(
      "errors.requestBudgetExceeded",
      "Your agents used your budget of {{limit}} API requests per minute in this organization. Retry in {{seconds}} s.",
      { limit: outcome.limit, seconds: outcome.retryAfterSeconds },
    ),
    code: "request_budget_exceeded" as const,
    retryAfterSeconds: outcome.retryAfterSeconds,
    limitPerMinute: outcome.limit,
    hint: translate(
      "errors.requestBudgetHint",
      "Read changes with GET /api/v1/changes?since=... (or the changes_since tool) instead of polling lists.",
    ),
  };
}

// NOTE: written over whatever the per-key or per-IP limiter already set on the way in. Those write
// `RateLimit-Limit` and the rest under their own spelling, and `set.headers` is a plain object, so a
// second spelling of the same name went out as a second header, read back joined: measured on the
// dev server, `RateLimit-Limit: 600, 5` (the key's budget and the person's). Every spelling of
// each name is dropped first, so the 429 carries the budget that refused it, once.
export function setBudgetRefusalHeaders(
  headers: Record<string, unknown>,
  outcome: Refused,
): void {
  const seconds = String(outcome.retryAfterSeconds);
  const values: Record<string, string> = {
    "Retry-After": seconds,
    "RateLimit-Limit": String(outcome.limit),
    "RateLimit-Remaining": "0",
    "RateLimit-Reset": seconds,
  };
  const names = new Set(Object.keys(values).map((name) => name.toLowerCase()));
  for (const key of Object.keys(headers)) {
    if (names.has(key.toLowerCase())) delete headers[key];
  }
  Object.assign(headers, values);
}

export async function chargeRequestBudget(
  request: Request,
  resource: "REST" | "MCP",
): Promise<BudgetOutcome> {
  // NOTE: no budget anywhere is no lookup either: an OAuth token's owner is a read of its own, which
  // the route's authentication repeats (Codex r6 on #807).
  if (!requestBudgetConfigured()) return { counted: false };
  const owner = await credentialBudgetOwner(request, resource);
  if (owner === null) return { counted: false };
  // NOTE: fazer-ai/projects#887. A suspended organization's credential goes uncounted to the route,
  // which records the access and answers 403 `organization_suspended`: an over-budget one would get a
  // 429 and a retry time instead, which no retry honors (Codex r6 on #895). MCP resolves the principal,
  // and refuses the suspension, before it charges.
  if (await isOrganizationSuspended(owner.orgId)) return { counted: false };
  return chargePersonRequest(owner.orgId, owner.personId);
}
