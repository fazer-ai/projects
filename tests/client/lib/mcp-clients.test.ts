import { describe, expect, test } from "bun:test";
import {
  isMcpClientKind,
  MCP_CLIENTS,
  mcpInstallSnippet,
} from "@/client/lib/mcp-clients";

// NOTE: fazer-ai/projects#821. The connect screen's snippets, one per client, none carrying a secret.

const URL = "https://projects.example.com/api/mcp";

describe("mcpInstallSnippet", () => {
  test("each client gets its own format, pointed at the server's address", () => {
    expect(mcpInstallSnippet("claude", URL)).toEqual({
      location: "terminal",
      code: `claude mcp add --transport http -s user projects ${URL}`,
    });
    expect(mcpInstallSnippet("codex", URL)).toEqual({
      location: "terminal",
      code: `codex mcp add projects --url ${URL}`,
    });
    expect(mcpInstallSnippet("copilot", URL)).toEqual({
      location: "terminal",
      code: `copilot mcp add --transport http projects ${URL}`,
    });
    const cursor = mcpInstallSnippet("cursor", URL);
    expect(cursor.location).toBe("~/.cursor/mcp.json");
    expect(JSON.parse(cursor.code)).toEqual({
      mcpServers: { projects: { url: URL } },
    });
    const antigravity = mcpInstallSnippet("antigravity", URL);
    expect(antigravity.location).toBe("~/.gemini/config/mcp_config.json");
    expect(JSON.parse(antigravity.code)).toEqual({
      mcpServers: { projects: { serverUrl: URL } },
    });
    expect(mcpInstallSnippet("hermes", URL)).toEqual({
      location: "~/.hermes/config.yaml",
      code: `mcp_servers:\n  projects:\n    url: "${URL}"\n    auth: oauth`,
    });
    const other = mcpInstallSnippet("other", URL);
    expect(other.location).toBe("client-config");
    expect(JSON.parse(other.code)).toEqual({
      mcpServers: { projects: { type: "http", url: URL } },
    });
  });

  test("no sign-in snippet carries a key or a header", () => {
    for (const kind of MCP_CLIENTS) {
      const { code } = mcpInstallSnippet(kind, URL);
      expect(code).not.toContain("PROJECTS_TOKEN");
      expect(code).not.toMatch(/authorization|bearer/i);
    }
  });
});

test("isMcpClientKind accepts only the listed clients", () => {
  expect(isMcpClientKind("codex")).toBe(true);
  expect(isMcpClientKind("claude-code")).toBe(false);
  expect(isMcpClientKind(null)).toBe(false);
});
