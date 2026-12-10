import { t } from "elysia";
import type {
  ApiKeyScope,
  ApiKeySummary,
} from "@/api/features/core/api-keys/api-keys.service";
import { docText } from "@/api/lib/openapi";
import { ADMIN_KEY_MAX_TTL_MS } from "@/shared/api-key-expiry";
import { ID_PATTERN } from "@/shared/ids";
import { API_KEY_NAME_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: The request and response shapes of key minting (`POST /agents/:id/api-keys`) and of every
// list that shows a key, so they cannot drift apart.

export const ScopeSchema = t.Union([
  t.Literal("read"),
  t.Literal("write"),
  t.Literal("admin"),
]);

export const ApiKeyCreateBody = t.Object({
  name: t.String({ minLength: 1, maxLength: API_KEY_NAME_MAX_LENGTH }),
  scopes: t.Array(ScopeSchema, {
    minItems: 1,
    maxItems: 3,
    uniqueItems: true,
    description: docText(
      "openapi.apiKeys.createBody.scopes",
      "API key scopes. Only an organization owner or admin can create a key with `admin`.",
    ),
  }),
  // NOTE: RFC 3339 with offset; validated as a format so a typo is a 422 from the schema. Whether
  // it is in the future is checked by the handler (`resolveExpiresAt`), which is the one 422 the
  // schema cannot express.
  expiresAt: t.Optional(
    t.String({
      format: "date-time",
      description: docText(
        "openapi.apiKeys.createBody.expiresAt",
        "Expiration time. Required for an `admin` key and must be at most seven days away for that scope. Keys with `read` or `write` may omit it when they do not include `admin`.",
      ),
    }),
  ),
  // NOTE: fazer-ai/projects#887. The instance operator's own agent's `admin` key for the operator's
  // MCP tools (suspending an organization), asked for on purpose: no other key reaches them.
  instanceOperator: t.Optional(
    t.Boolean({
      description: docText(
        "openapi.apiKeys.createBody.instanceOperator",
        "`instanceOperator: true` grants access to the instance operator’s MCP tools. Only the instance operator may use it, and the key must include `admin`.",
      ),
    }),
  ),
});

export const ApiKeyCreated = t.Object({
  id: t.String(),
  prefix: t.String(),
  token: t.String({
    description: docText(
      "openapi.apiKeys.shownOnceNotStoredOnly",
      "Shown once. Not stored; only its sha256 is.",
    ),
  }),
});

// NOTE: The pattern is the shape only; the VALUE still has to be range-checked with `parseId`,
// because 19 digits reach past the signed-bigint ceiling and Postgres, not the schema, is what
// would reject it (as a 500).
export const ApiKeyIdParam = t.String({ pattern: ID_PATTERN });

// NOTE: `null` = no expiry, a Date = the parsed instant, `"past"` = a well-formed instant that has
// already gone by (a key that could never authenticate is a caller mistake, so 422).
export function resolveExpiresAt(
  value: string | undefined,
  now = new Date(),
): Date | null | "past" {
  if (value === undefined) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "past";
  return parsed.getTime() <= now.getTime() ? "past" : parsed;
}

export type KeyExpiry =
  | { ok: true; expiresAt: Date | null }
  | { ok: false; reason: "past" | "admin_needs_expiry" | "admin_too_long" };

// NOTE: The whole expiry rule of a new key (fazer-ai/projects#80): in the future when set, and for
// an `admin` key, set and no more than `ADMIN_KEY_MAX_TTL_MS` away. Depends on the clock, so a
// route calls it inside its ledger `run` (see the minting route).
export function resolveKeyExpiry(
  value: string | undefined,
  scopes: readonly ApiKeyScope[],
  now = new Date(),
): KeyExpiry {
  const expiresAt = resolveExpiresAt(value, now);
  if (expiresAt === "past") return { ok: false, reason: "past" };
  if (scopes.includes("admin")) {
    if (expiresAt === null) return { ok: false, reason: "admin_needs_expiry" };
    if (expiresAt.getTime() - now.getTime() > ADMIN_KEY_MAX_TTL_MS) {
      return { ok: false, reason: "admin_too_long" };
    }
  }
  return { ok: true, expiresAt };
}

export function uniqueScopes(scopes: readonly ApiKeyScope[]): ApiKeyScope[] {
  return (["read", "write", "admin"] as const).filter((s) =>
    scopes.includes(s),
  );
}

export function serializeApiKey(key: ApiKeySummary) {
  return {
    id: key.id.toString(),
    name: key.name,
    prefix: key.prefix,
    scopes: key.scopes,
    instanceOperator: key.instanceOperator,
    expiresAt: key.expiresAt,
    revokedAt: key.revokedAt,
    lastUsedAt: key.lastUsedAt,
    createdAt: key.createdAt,
  };
}
