import type { TFunction } from "i18next";
import type {
  ApiKeyCreateInput,
  ApiKeyCreateResult,
  CreatedApiKey,
} from "@/client/components/api-keys/ApiKeyCreateModal";
import { isRetryableIdempotentWriteStatus } from "@/client/lib/idempotency";
import { apiErrorMessage } from "@/client/lib/utils";
import { MCP_SERVER_NAME } from "@/shared/agent-plugin";

// NOTE: the path the MCP transport answers on.
export const MCP_PATH = "/api/mcp";

export function mcpServerUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}${MCP_PATH}`;
}

// NOTE: `window.location.origin` is the URL THIS BROWSER happened to reach the app by, which is
// not necessarily the URL an MCP client should keep: behind a reverse proxy, a different local
// port during dev, or any address that is not the canonical one, the pasted command would carry a
// host that does not work the next time. `publicUrl` (server config, exposed on `/auth/me`) is the
// canonical address the operator configured; `window.location.origin` is only the fallback for a
// server that never set one (self-hosted dev, no PUBLIC_URL).
export function resolveMcpOrigin(publicUrl: string | undefined): string {
  return publicUrl || window.location.origin;
}

// NOTE: The sign-in way in (fazer-ai/projects#190): no header and no variable. `-s user`, since without
// it Claude Code stores the server for the directory the command ran in only. Claude Code finds the
// OAuth discovery pointer on its first 401, registers itself and opens this app in the browser,
// where the person picks the agent it acts as.
export function mcpOAuthAddCommand(origin: string): string {
  return `claude mcp add --transport http -s user ${MCP_SERVER_NAME} ${mcpServerUrl(origin)}`;
}

function isCreatedApiKey(data: unknown): data is CreatedApiKey {
  return (
    typeof data === "object" &&
    data !== null &&
    "id" in data &&
    "prefix" in data &&
    "token" in data
  );
}

export interface ApiKeyCreatePostOptions {
  headers: { "idempotency-key": string };
}

// NOTE: What either screen's Eden call looks like once the Idempotency-Key header is built here
// instead of at the call site: `(input, options) => api...post(input, options)`. `data`/`error` are
// left loose (the shape `apiErrorMessage` already expects), on purpose: this is an adapter over
// "any POST that answers a created key or a refusal", not a mirror of one route's generated type,
// which docs/eden-treaty.md reserves for a real response type.
export type ApiKeyCreatePost = (
  input: ApiKeyCreateInput,
  options: ApiKeyCreatePostOptions,
) => Promise<{
  data: unknown;
  error: { status?: number; value?: unknown } | null | undefined;
}>;

// NOTE: The one place that builds the Idempotency-Key header and reads the response for a key
// creation (`POST /agents/:id/api-keys`, which answers `{ id, prefix, token }` and submits through
// `withRequestIdempotency`). Building the header HERE, not in each page's callback, is what makes
// "a screen forgets to forward the caller's Idempotency-Key" impossible instead of merely tested:
// review found exactly that bug in the admin screen, which built its own call with no header at
// all. `post` is injected so this function is exercised directly with a fake `post`, with no page
// render needed.
export async function submitApiKeyCreate(
  post: ApiKeyCreatePost,
  input: ApiKeyCreateInput,
  idempotencyKey: string,
  t: TFunction,
  fallbackMessage: string,
): Promise<ApiKeyCreateResult> {
  const { data, error } = await post(input, {
    headers: { "idempotency-key": idempotencyKey },
  });
  if (isCreatedApiKey(data)) return { ok: true, key: data };
  return {
    ok: false,
    message: apiErrorMessage(t, error, fallbackMessage),
    retryable: isRetryableIdempotentWriteStatus(error?.status ?? 0),
  };
}
