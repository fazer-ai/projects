import { MCP_SERVER_NAME } from "@/shared/agent-plugin";

// NOTE: the MCP clients the connect screen offers, in the order its picker shows them, ported from
// the template's `src/client/lib/mcp.ts` (fullstack-master#286, fazer-ai/projects#821). "other" is
// the way in for any client configured by an `mcpServers` file.
export const MCP_CLIENTS = [
  "claude",
  "codex",
  "cursor",
  "copilot",
  "antigravity",
  "hermes",
  "other",
] as const;

export type McpClientKind = (typeof MCP_CLIENTS)[number];

export function isMcpClientKind(value: unknown): value is McpClientKind {
  return (MCP_CLIENTS as readonly unknown[]).includes(value);
}

// NOTE: the client this person uses, a per-viewer convenience, so browser storage is its home; every
// read and write is guarded because storage can be missing or throw (private windows, blocked site
// data).
const STORAGE_KEY = "@app:mcp-client";
const DEFAULT_CLIENT: McpClientKind = "claude";

export function readStoredMcpClient(): McpClientKind {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return isMcpClientKind(stored) ? stored : DEFAULT_CLIENT;
  } catch {
    return DEFAULT_CLIENT;
  }
}

export function storeMcpClient(kind: McpClientKind) {
  try {
    localStorage.setItem(STORAGE_KEY, kind);
  } catch {
    // NOTE: not remembered this time; the picker still works.
  }
}

// NOTE: where a snippet goes: a shell command, a config file path, or (for "other") whatever MCP
// settings the client has.
export interface McpInstallSnippet {
  location: "terminal" | "client-config" | `~/${string}`;
  code: string;
}

// NOTE: the sign-in path, one builder per client, because the formats really differ (flags,
// `serverUrl` vs `url`, YAML). No secret in any of them: every client signs in through the OAuth
// flow the URL advertises, and the consent screen asks which agent it acts as. Claude Code's is
// added for the user (`-s user`), so it works from any folder.
export function mcpInstallSnippet(
  kind: McpClientKind,
  url: string,
): McpInstallSnippet {
  switch (kind) {
    case "claude":
      return {
        location: "terminal",
        code: `claude mcp add --transport http -s user ${MCP_SERVER_NAME} ${url}`,
      };
    case "codex":
      return {
        location: "terminal",
        code: `codex mcp add ${MCP_SERVER_NAME} --url ${url}`,
      };
    case "cursor":
      return {
        location: "~/.cursor/mcp.json",
        code: JSON.stringify(
          { mcpServers: { [MCP_SERVER_NAME]: { url } } },
          null,
          2,
        ),
      };
    case "copilot":
      return {
        location: "terminal",
        code: `copilot mcp add --transport http ${MCP_SERVER_NAME} ${url}`,
      };
    case "antigravity":
      return {
        location: "~/.gemini/config/mcp_config.json",
        code: JSON.stringify(
          { mcpServers: { [MCP_SERVER_NAME]: { serverUrl: url } } },
          null,
          2,
        ),
      };
    case "hermes":
      return {
        location: "~/.hermes/config.yaml",
        code: `mcp_servers:\n  ${MCP_SERVER_NAME}:\n    url: "${url}"\n    auth: oauth`,
      };
    case "other":
      // NOTE: `type` is named because Claude Code skips an `.mcp.json` entry that has a `url` and no
      // transport; clients that do not use it ignore it.
      return {
        location: "client-config",
        code: JSON.stringify(
          { mcpServers: { [MCP_SERVER_NAME]: { type: "http", url } } },
          null,
          2,
        ),
      };
  }
}
