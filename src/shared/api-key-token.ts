// Token shape and hashing for API keys, with no dependency on the application (no Prisma
// singleton, no `@/config`), so `scripts/mint-agent-key.ts` can mint a credential with nothing but
// DATABASE_URL in the environment. See the note at the top of `src/shared/handles.ts`.
import { createHash } from "node:crypto";

export const API_KEY_PREFIX = "fzp_";
// NOTE: 32 random bytes in base64url are exactly 43 characters, no padding.
export const API_KEY_TOKEN_RE = /^fzp_[A-Za-z0-9_-]{43}$/;
export const API_KEY_DISPLAY_PREFIX_LENGTH = 12;
export const API_KEY_SCOPES = ["read", "write", "admin"] as const;

// NOTE: Declared here rather than imported from the generated Prisma client, so this module stays
// free of it. `api-keys.service.ts` asserts the two agree, so a scope added to the enum without
// being added here fails to type-check instead of silently diverging.
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

// NOTE: `crypto.getRandomValues` is the Web Crypto CSPRNG; 256 bits is the same strength as the
// `agents` and `bi` keys this design was copied from.
export function generateApiKeyToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `${API_KEY_PREFIX}${Buffer.from(bytes).toString("base64url")}`;
}

export function hashApiKeyToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function apiKeyPrefixOf(token: string): string {
  return token.slice(0, API_KEY_DISPLAY_PREFIX_LENGTH);
}
