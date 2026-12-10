import type { TFunction } from "i18next";
import type {
  ApiKeyCreateInput,
  ApiKeyCreateResult,
  CreatedApiKey,
} from "@/client/components/api-keys/ApiKeyCreateModal";
import { isRetryableIdempotentWriteStatus } from "@/client/lib/idempotency";
import { apiErrorMessage } from "@/client/lib/utils";
import { KEY_READ_COMMAND } from "@/shared/agent-plugin";
import { platformOfUserAgent } from "@/shared/agent-sessions";

// NOTE: The name Claude Code registers the server under, and the path the MCP transport answers on.
// The server itself is a later issue; the command is shown now so a key minted here is ready to be
// pasted the day it lands, without anyone coming back to this screen.
export const MCP_SERVER_NAME = "projects";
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

// NOTE: the variable the command references instead of the key (fazer-ai/projects#181), the same
// name docs/mcp.md uses. The header goes in SINGLE quotes so the shell leaves `${PROJECTS_TOKEN}`
// alone: Claude Code stores the reference literally and expands it from its own environment at
// every connect. In double quotes the shell expanded it first and the plaintext key landed in
// ~/.claude.json and in the shell history. The command takes no token on purpose, so no screen can
// put one in it.
export const MCP_TOKEN_ENV = "PROJECTS_TOKEN";

// NOTE: `-s user` on both commands (fazer-ai/projects#190): without it Claude Code stores the server
// for the directory the command ran in only, and a session opened anywhere else does not see it.
export function mcpAddCommand(origin: string): string {
  return `claude mcp add --transport http -s user ${MCP_SERVER_NAME} ${mcpServerUrl(origin)} --header 'Authorization: Bearer \${${MCP_TOKEN_ENV}}'`;
}

// NOTE: Codex's key path (fazer-ai/projects#821): it reads the bearer token from PROJECTS_TOKEN every
// time it connects, so the key is never written to its config. Flag checked against codex-cli 0.171.0.
export function mcpCodexAddCommand(origin: string): string {
  return `codex mcp add ${MCP_SERVER_NAME} --url ${mcpServerUrl(origin)} --bearer-token-env-var ${MCP_TOKEN_ENV}`;
}

// NOTE: The sign-in way in (fazer-ai/projects#190): no header and no variable. Claude Code finds the
// OAuth discovery pointer on its first 401, registers itself and opens this app in the browser,
// where the person picks the agent it acts as.
export function mcpOAuthAddCommand(origin: string): string {
  return `claude mcp add --transport http -s user ${MCP_SERVER_NAME} ${mcpServerUrl(origin)}`;
}

// NOTE: sets the variable from a key just created without the key ever being on a command line:
// `read -s` takes the pasted token from the terminal without echoing it, so neither the screen nor
// the shell history keeps it. Same spelling in bash and zsh. The Windows PowerShell form
// (fazer-ai/projects#1059) is the same one agent_setup gives, so the screen and the tool agree.
export function mcpTokenPromptCommand(): string {
  return KEY_READ_COMMAND.posix;
}

export function mcpTokenPromptCommandWindows(): string {
  return KEY_READ_COMMAND.windows;
}

// NOTE: fazer-ai/projects#1059: a viewer on Windows may run the client in PowerShell, which has no
// `read -s` and no `&&` in 5.1, or in WSL and Git Bash, which have both. The screens show the
// PowerShell form next to the POSIX one, never instead of it.
export function viewerIsWindows(): boolean {
  return (
    platformOfUserAgent(
      typeof navigator === "undefined" ? "" : navigator.userAgent,
    ) === "windows"
  );
}

// NOTE: the lasting form, for a shell profile: the variable comes from a secret manager reference
// (1Password's CLI here), so no file holds the key either.
export function mcpTokenSecretManagerCommand(): string {
  return `export ${MCP_TOKEN_ENV}="$(op read 'op://<vault>/<item>/<field>')"`;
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
