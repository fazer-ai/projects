import { createHash } from "node:crypto";
import { projectsSkill } from "@/api/features/agent-plugin/skill";
import {
  CLAUDE_PLUGIN_SERVER,
  claudeHookServer,
  claudeToolPrefix,
  codexHookServer,
  codexToolPrefix,
  toolMatcher,
} from "@/shared/agent-plugin";

// NOTE: fazer-ai/projects#1034 (docs/agent-plugin.md). The files of the repo an instance serves at
// /git/plugins.git: one marketplace per client at the root, and one plugin per client under
// `plugins/`, because the hooks differ (the client's name is a literal, and each client names the
// bundled server its own way). Pure: the same inputs give the same bytes, which is what makes the
// served commit and the plugin version deterministic.

export interface PluginFilesInput {
  slug: string;
  // NOTE: the instance's public URL (PUBLIC_URL), never a request's origin: the plugin is one
  // repo for every caller, and the MCP server it bundles must be the address that keeps working.
  publicUrl: string;
}

export type PluginFiles = Record<string, string>;

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

// NOTE: the hooks of #1033: `PostToolUse` on every tool of the bundled server links the session to
// the task it used, `SessionStart` after a compaction gives the model back the tasks it worked on.
// Claude Code's also carries the `UserPromptSubmit` title hook of #1042: the name a person gives a
// session (`/rename`, `--name`) reaches only that event (measured on 2.1.335: not `PostToolUse`), so
// it is one light call per message, and the server stores nothing for a session with no task
// (Gabriel, 2026-12-03). Codex hands no title to any hook.
function touchHook(
  server: string,
  client: "claude-code" | "codex",
  extra: Record<string, string> = {},
) {
  return {
    type: "mcp_tool",
    server,
    tool: "agent_session_touch",
    input: {
      client,
      session: `\${session_id}`,
      cwd: `\${cwd}`,
      tool: `\${tool_name}`,
      input: `\${tool_input}`,
      response: `\${tool_response}`,
      ...extra,
    },
  };
}

// NOTE: fazer-ai/projects#1238: what others changed on the tasks the session works with, told on
// each message of the person and after each tool call of the bundled server (a long run with no
// message). A hook of its own, so a server from before it refuses only this one.
function newsHook(
  server: string,
  client: "claude-code" | "codex",
  event: "UserPromptSubmit" | "PostToolUse",
) {
  return {
    type: "mcp_tool",
    server,
    tool: "agent_session_news",
    input: {
      client,
      session: `\${session_id}`,
      event,
      ...(event === "PostToolUse"
        ? {
            tool: `\${tool_name}`,
            input: `\${tool_input}`,
            response: `\${tool_response}`,
          }
        : {}),
    },
  };
}

function hooksFile(
  client: "claude-code" | "codex",
  server: string,
  prefix: string,
) {
  return {
    hooks: {
      PostToolUse: [
        {
          matcher: toolMatcher(prefix),
          hooks: [
            touchHook(server, client),
            // NOTE: fazer-ai/projects#1121: the same call with the transcript, whose folder names
            // the directory the session was opened in, which `cwd` stops being after a `cd`. A hook
            // of its own because a server from before #1121 refuses an argument it does not know:
            // rolled back to one, only this hook fails and the one above still records. Codex's
            // `cwd` never follows a `cd`, and its transcript's folder is a date.
            ...(client === "claude-code"
              ? [
                  touchHook(server, client, {
                    transcript: `\${transcript_path}`,
                  }),
                ]
              : []),
            newsHook(server, client, "PostToolUse"),
          ],
        },
      ],
      SessionStart: [
        {
          matcher: "compact",
          hooks: [
            {
              type: "mcp_tool",
              server,
              tool: "agent_session_context",
              input: { client, session: `\${session_id}` },
            },
          ],
        },
      ],
      UserPromptSubmit: [
        {
          hooks: [
            ...(client === "claude-code"
              ? [
                  {
                    type: "mcp_tool",
                    server,
                    tool: "agent_session_touch",
                    input: {
                      client,
                      session: `\${session_id}`,
                      title: `\${session_title}`,
                    },
                  },
                ]
              : []),
            newsHook(server, client, "UserPromptSubmit"),
          ],
        },
      ],
    },
  };
}

// NOTE: the plugin's version is its content, so a release that leaves the plugin alone does not make
// a client download it again (and Codex does not ask for a new hook review). Both clients update on
// any different version string, lower included (measured: Claude Code 2.1.335 went from 0.0.0-ffff to
// 0.0.0-0000), so a hash is enough.
function contentHash(files: PluginFiles): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    hash
      .update(path)
      .update("\0")
      .update(files[path] ?? "")
      .update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

// NOTE: the manifest is hashed too, written with no version (the version cannot hash itself), so a
// release that changes only the manifest still moves the version (fazer-ai/projects#1059). The `h`
// keeps the pre-release identifier alphanumeric: twelve hex digits can all be digits, and a numeric
// identifier with a leading zero is not valid semver.
export function pluginVersion(
  body: PluginFiles,
  manifestPath: string,
  manifest: (version: string) => string,
): string {
  return `1.0.0-h${contentHash({ ...body, [manifestPath]: manifest("") })}`;
}
const DESCRIPTION =
  "fazer.ai projects: tasks and projects over MCP, with the hooks that link each agent session to the tasks it worked on.";

export function buildPluginFiles({
  slug,
  publicUrl,
}: PluginFilesInput): PluginFiles {
  const origin = publicUrl.replace(/\/+$/, "");
  const mcpUrl = `${origin}/api/mcp`;
  const skill = projectsSkill(origin);

  // NOTE: Claude Code: `.mcp.json` with the transport named (an entry with a `url` and no `type` is
  // skipped), signing in through the OAuth flow the URL advertises, so no key is ever written.
  const claudeBody: PluginFiles = {
    ".mcp.json": json({
      mcpServers: { [CLAUDE_PLUGIN_SERVER]: { type: "http", url: mcpUrl } },
    }),
    "hooks/hooks.json": json(
      hooksFile("claude-code", claudeHookServer(slug), claudeToolPrefix(slug)),
    ),
    "skills/projects/SKILL.md": skill,
  };
  const claudeManifest = (version: string) =>
    json({
      name: slug,
      version,
      description: DESCRIPTION,
      author: { name: "fazer.ai" },
      homepage: origin,
    });
  const claudeVersion = pluginVersion(
    claudeBody,
    ".claude-plugin/plugin.json",
    claudeManifest,
  );

  // NOTE: Codex reads `mcpServers` from the file the manifest names and the hooks from
  // `hooks/hooks.json` by default (measured on codex-cli 0.171.0).
  const codexBody: PluginFiles = {
    ".mcp.json": json({ mcpServers: { [slug]: { url: mcpUrl } } }),
    "hooks/hooks.json": json(
      hooksFile("codex", codexHookServer(slug), codexToolPrefix(slug)),
    ),
    "skills/projects/SKILL.md": skill,
  };
  const codexManifest = (version: string) =>
    json({
      name: slug,
      version,
      description: DESCRIPTION,
      skills: "./skills/",
      mcpServers: "./.mcp.json",
      interface: {
        displayName: "fazer.ai projects",
        shortDescription:
          "Tasks and projects, with agent sessions linked to them",
        category: "Productivity",
      },
      author: { name: "fazer.ai" },
      homepage: origin,
    });
  const codexVersion = pluginVersion(
    codexBody,
    ".codex-plugin/plugin.json",
    codexManifest,
  );

  const files: PluginFiles = {
    ".claude-plugin/marketplace.json": json({
      name: slug,
      owner: { name: "fazer.ai" },
      metadata: { description: `fazer.ai projects at ${origin}` },
      plugins: [
        {
          name: slug,
          source: "./plugins/claude-code",
          description: DESCRIPTION,
          version: claudeVersion,
        },
      ],
    }),
    ".agents/plugins/marketplace.json": json({
      name: slug,
      interface: { displayName: `fazer.ai projects (${new URL(origin).host})` },
      plugins: [
        {
          name: slug,
          source: { source: "local", path: "./plugins/codex" },
          policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
          category: "Productivity",
        },
      ],
    }),
    "plugins/claude-code/.claude-plugin/plugin.json":
      claudeManifest(claudeVersion),
    "plugins/codex/.codex-plugin/plugin.json": codexManifest(codexVersion),
  };
  for (const [path, content] of Object.entries(claudeBody)) {
    files[`plugins/claude-code/${path}`] = content;
  }
  for (const [path, content] of Object.entries(codexBody)) {
    files[`plugins/codex/${path}`] = content;
  }
  return files;
}

// NOTE: what a deploy compares to decide whether the served commit moves: the whole tree.
export function pluginTreeKey(files: PluginFiles): string {
  return contentHash(files);
}
