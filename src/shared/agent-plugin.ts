// NOTE: fazer-ai/projects#1034 (docs/agent-plugin.md). Each instance serves its own plugin for Claude
// Code and Codex over git, built from the version it runs. These are the names both the server (the
// plugin it synthesizes, the `agent_setup` tool) and the client (the setup screen) agree on, so a
// command on the screen and the plugin it installs never disagree.

export const PLUGIN_GIT_PATH = "/git/plugins.git";

// NOTE: one slug names the marketplace, the plugin and, in Codex, the bundled MCP server (Claude Code's
// is `CLAUDE_PLUGIN_SERVER`). Lowercase words split by single hyphens: it is the `enabledPlugins` key
// (`<plugin>@<marketplace>`) in Claude Code and part of the tool prefix in both clients, so it is
// permanent once people install it.
export const PLUGIN_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const PLUGIN_SLUG_MAX = 64;

export function isPluginSlug(value: string): boolean {
  return value.length <= PLUGIN_SLUG_MAX && PLUGIN_SLUG_PATTERN.test(value);
}

// NOTE: the default slug, from the public URL's host (and port, when it has one), so two instances
// never collide: projects.fazer.ai is `projects-fazer-ai`, projects.example.org is
// `projects-example-org`, and a host that does not start with "projects" gets it as a prefix
// (example.com is `projects-example-com`), so the plugin still says what it is.
export function pluginSlugFromUrl(publicUrl: string): string {
  let host: string;
  try {
    host = new URL(publicUrl).host.toLowerCase();
  } catch {
    host = "localhost";
  }
  const words = host
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .filter(Boolean);
  if (words[0] !== "projects") words.unshift("projects");
  return words.join("-").slice(0, PLUGIN_SLUG_MAX).replace(/-+$/, "");
}

// NOTE: how each client names the bundled server's tools and how a hook names the server, measured on
// Claude Code 2.1.335 and codex-cli 0.171.0 (docs/agent-plugin.md, "Measured"). Claude Code keeps the
// hyphens and prefixes the plugin (`mcp__plugin_<plugin>_<server>__<tool>`, hook server
// `plugin:<plugin>:<server>`); Codex turns hyphens into underscores and has no plugin prefix
// (`mcp__<server>__<tool>`, hook server `<server>`).
//
// NOTE: fazer-ai/projects#1183. In Claude Code the plugin already tells two instances apart, so its
// server is a fixed `projects` (`plugin:projects-fazerai-com:projects`, not the slug twice). Codex has
// no plugin prefix, so its server keeps the slug, or two instances would share every tool name.
export const CLAUDE_PLUGIN_SERVER = "projects";

export function claudeToolPrefix(slug: string): string {
  return `mcp__plugin_${slug}_${CLAUDE_PLUGIN_SERVER}__`;
}

export function claudeHookServer(slug: string): string {
  return `plugin:${slug}:${CLAUDE_PLUGIN_SERVER}`;
}

export function codexToolPrefix(slug: string): string {
  return `mcp__${slug.replaceAll("-", "_")}__`;
}

export function codexHookServer(slug: string): string {
  return slug;
}

// NOTE: a hook matcher for every tool of the bundled server, and nothing else. The tool part is the
// server's own naming (`task_get`, `agent_session_touch`).
export function toolMatcher(prefix: string): string {
  return `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[a-z]+(_[a-z]+)*$`;
}

export const AGENT_SETUP_CLIENTS = [
  "claude-code",
  "codex",
  "other-hooks",
  "no-hooks",
] as const;

export type AgentSetupClient = (typeof AGENT_SETUP_CLIENTS)[number];

export function isAgentSetupClient(value: unknown): value is AgentSetupClient {
  return (AGENT_SETUP_CLIENTS as readonly unknown[]).includes(value);
}

export function pluginGitUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}${PLUGIN_GIT_PATH}`;
}

// NOTE: the exact commands of each step, shared by the screen and the `agent_setup` tool, so both
// say the same thing. Never `--dangerously-bypass-hook-trust`: the Codex review is the person's.
export interface AgentSetupCommands {
  addMarketplace: string;
  install: string;
  signIn: string;
  update: string;
  // NOTE: the same update in Windows PowerShell, whose 5.1 has no `&&` and whose `;` runs the second
  // command after a failed first one (fazer-ai/projects#1059); `if ($?)` runs it only on success.
  updateWindows: string;
  // NOTE: removes the installed plugin (docs/agent-plugin.md, "removal"), for a client that falls back
  // to a key after the plugin's browser sign-in failed: its hooks would keep calling a server it is
  // not signed in to (Codex r8 on #1060).
  remove: string;
}

// NOTE: read an API key into PROJECTS_TOKEN without echoing it or leaving it in the shell's history,
// for the terminal the client is launched from: a POSIX shell, or Windows PowerShell (5.1 and 7),
// where `read -rs` and `export` do not exist (fazer-ai/projects#1059).
export const KEY_READ_COMMAND = {
  posix: "read -rs PROJECTS_TOKEN && export PROJECTS_TOKEN",
  windows:
    "$env:PROJECTS_TOKEN = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'projects key')).Password",
} as const;

// NOTE: the name a server added without the plugin is registered under, in every client.
export const MCP_SERVER_NAME = "projects";

// NOTE: the variable the key commands reference instead of the key (fazer-ai/projects#181).
export const MCP_TOKEN_ENV = "PROJECTS_TOKEN";

// NOTE: the commands that connect a client by a key, in one place for the screen, the copied
// instructions and `agent_setup` (fazer-ai/projects#1490). Single quotes, so the shell leaves the
// reference for Claude Code to expand at each connection (docs/mcp.md).
export function claudeKeyCommand(mcpUrl: string): string {
  return `claude mcp add --transport http -s user ${MCP_SERVER_NAME} ${mcpUrl} --header 'Authorization: Bearer \${${MCP_TOKEN_ENV}}'`;
}

export function codexKeyCommand(mcpUrl: string): string {
  return `codex mcp add ${MCP_SERVER_NAME} --url ${mcpUrl} --bearer-token-env-var ${MCP_TOKEN_ENV}`;
}

// NOTE: Claude Code refuses to add a name it already has (exit 1, measured on 2.1.358), and Codex
// replaces it (0.177.3).
export const CLAUDE_SHOW_SERVER = `claude mcp get ${MCP_SERVER_NAME}`;
export const CODEX_SHOW_SERVER = `codex mcp get ${MCP_SERVER_NAME}`;
export const CLAUDE_REMOVE_SERVER = `claude mcp remove ${MCP_SERVER_NAME} -s user`;
export const CODEX_REMOVE_SERVER = `codex mcp remove ${MCP_SERVER_NAME}`;

// NOTE: the examples for a second server by key next to the first. Another name alone is not enough:
// every client expands the variable in each server's header, so with one variable the server already
// there would receive this instance's key (Claude r1 on fazer-ai/projects#1492).
export const SECOND_SERVER_NAME = "projects2";
export const SECOND_TOKEN_ENV = "PROJECTS2_TOKEN";

// NOTE: Hermes resolves the reference from its environment, `~/.hermes/.env` included, at each
// connection (measured with `hermes mcp test`).
export const HERMES_ENV_FILE = "~/.hermes/.env";
export function hermesKeyConfig(mcpUrl: string): string {
  return `mcp_servers:\n  ${MCP_SERVER_NAME}:\n    url: "${mcpUrl}"\n    headers:\n      Authorization: "Bearer \${${MCP_TOKEN_ENV}}"`;
}

// NOTE: with PLUGIN_SLUG=projects, Codex's plugin server and one added by hand share the name, and
// Codex uses the one added by hand (measured on 0.177.3), so it goes before the plugin signs in.
export function manualServerHidesPlugin(
  client: "claude" | "codex",
  slug: string,
): boolean {
  return client === "codex" && codexHookServer(slug) === MCP_SERVER_NAME;
}

export function claudeCodeSetup(
  origin: string,
  slug: string,
): AgentSetupCommands {
  return {
    addMarketplace: `claude plugin marketplace add ${pluginGitUrl(origin)}`,
    install: `claude plugin install ${slug}@${slug}`,
    signIn: "/mcp",
    // NOTE: the marketplace update fetches the new version, and only `plugin update` swaps the
    // installed copy (measured on 2.1.335 by the verifier of #1058).
    update: `claude plugin marketplace update ${slug} && claude plugin update ${slug}@${slug}`,
    updateWindows: `claude plugin marketplace update ${slug}; if ($?) { claude plugin update ${slug}@${slug} }`,
    remove: `claude plugin uninstall ${slug}@${slug}`,
  };
}

export function codexSetup(origin: string, slug: string): AgentSetupCommands {
  return {
    addMarketplace: `codex plugin marketplace add ${pluginGitUrl(origin)}`,
    install: `codex plugin add ${slug}@${slug}`,
    signIn: `codex mcp login ${slug}`,
    update: `codex plugin marketplace upgrade ${slug}`,
    updateWindows: `codex plugin marketplace upgrade ${slug}`,
    remove: `codex plugin remove ${slug}@${slug}`,
  };
}
