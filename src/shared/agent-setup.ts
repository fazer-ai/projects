import {
  type AgentSetupClient,
  claudeCodeSetup,
  claudeHookServer,
  codexSetup,
  KEY_READ_COMMAND,
  pluginGitUrl,
} from "@/shared/agent-plugin";

// NOTE: fazer-ai/projects#1034 (docs/agent-plugin.md). What `agent_setup` answers: the steps to
// record this instance's agent sessions in one client, in the order to run them, so a person can paste
// one line to their agent ("set up projects for Claude Code") or read the same steps on Settings →
// Agents. The commands come from `src/shared/agent-plugin.ts`, the same ones the screen shows. English,
// like every tool description: the agent relays it in the person's language.

export interface AgentSetupStep {
  text: string;
  command?: string;
  // NOTE: the same command for Windows PowerShell, when it differs (fazer-ai/projects#1059).
  windowsCommand?: string;
}

export interface AgentSetup {
  client: AgentSetupClient;
  plugin: { slug: string; gitUrl: string } | null;
  steps: AgentSetupStep[];
  check: string;
  // NOTE: with the browser sign-in on, the same client by an API key, for one that cannot open a
  // browser (a remote machine, a server): the steps the instance gives with the sign-in off
  // (fazer-ai/projects#1059), with a check of its own, since the key is not the credential asking.
  keyPath?: { text: string; steps: AgentSetupStep[]; check: string };
}

// NOTE: a check the credential can run: task_get and task_agent_sessions need read, so a write-only
// one asks the person to look at the task in the app instead (Codex r2 on #1058).
function checkFor(scopes: readonly string[], linked: "hook" | "link"): string {
  const first =
    linked === "hook"
      ? "call any projects tool on a task"
      : "call agent_session_link";
  if (scopes.includes("read")) {
    return linked === "hook"
      ? "Check: call any projects tool on a task (task_get on a task you can see), then task_agent_sessions on that task lists this session."
      : "Check: after agent_session_link, task_agent_sessions on one of those tasks lists this session.";
  }
  return `Check: ${first}, then ask your person to open that task in the app: its Agent sessions section lists this session. This credential has no read scope, so it cannot list them itself.`;
}

// NOTE: fazer-ai/projects#1061. The check of a client connected by a key still to be created: its scopes
// are the ones picked then, not those of the credential asking, so it says what each key can run and
// that a forbidden answer is the scope, not the connection.
function keyCheckFor(linked: "hook" | "link"): string {
  const inApp =
    "ask your person to open that task in the app: its Agent sessions section lists this session.";
  const forbidden =
    "A key with no read scope gets forbidden from task_get and task_agent_sessions: that is its scope, not a failed connection.";
  return linked === "hook"
    ? `Check, by the scopes the new key was created with. With read: call task_get on a task you can see, then task_agent_sessions on that task lists this session. Without read: after the first change your person asks for on a task (task_update, say), ${inApp} ${forbidden}`
    : `Check, by the scopes the new key was created with: call agent_session_link on a task, which any scope may do. With read, task_agent_sessions on that task lists this session. Without read, ${inApp} ${forbidden}`;
}

export interface AgentSetupContext {
  origin: string;
  slug: string;
  // NOTE: MCP_DCR_ENABLED. Off, a client that registered nothing by hand cannot finish the browser
  // sign-in, so the plugin (whose server signs in only that way) is not offered, and every step goes
  // by an API key instead (Codex r1 on #1058).
  clientRegistration: boolean;
  // NOTE: the scopes of the credential asking, so a read-only one is not told to call a write tool.
  scopes: readonly string[];
}

const HOOKS_STEP = (server: string) =>
  `Add two hooks of type mcp_tool to your client's config, both calling this server by the name you registered it under (${server}): after every tool call of this server (PostToolUse, matched by that server's tool names), call agent_session_touch with client (your client's lowercase name), session (the session id), cwd, tool (the tool name), input (the tool input) and response (the tool response); when a session starts after a compaction (SessionStart, matcher compact), call agent_session_context with client and session. In Claude Code, add a second PostToolUse hook with the same matcher and the same arguments plus transcript (the transcript path): it keeps the folder the session was opened in after the agent changes folder. The Agents and MCP guide has the exact blocks for Claude Code and Codex to adapt.`;

// NOTE: fazer-ai/projects#1061. The plugin's title hook by hand: only this event carries the name a
// person gives a session (docs/agent-plugin.md), and Codex hands no name to any hook.
const CLAUDE_TITLE_HOOK_STEP = `Add one more mcp_tool hook, on UserPromptSubmit with no matcher, calling agent_session_touch on the same server with client (claude-code), session (\${session_id}) and title (\${session_title}). It is the only event that carries the name your person gives a session with /rename or --name: without it, the task shows the client's name instead. It runs on every message of every session and sends the session's id and name, never the message.`;

// NOTE: a client whose hooks only run shell commands (Cursor's, for one) cannot call an MCP tool from
// them, so the mcp_tool hooks do not apply and it links its sessions as a client with no hooks does
// (fazer-ai/projects#1059).
const COMMAND_HOOKS_STEP =
  "If your client's hooks can only run shell commands, not call an MCP tool, they cannot do this: skip them and, after working on tasks, call agent_session_link with client (your client's lowercase name), session (your session id), cwd (the folder you run in) and taskIds (the tasks you worked on).";

// NOTE: the key's scopes are the agent's work, never the recording: the hooks and agent_session_link
// take no scope, so a read-only agent stays read-only (fazer-ai/projects#1059).
const NO_SIGN_IN =
  "This instance does not let a client register itself, so the browser sign-in is off: ";

function keySteps(
  client: AgentSetupClient,
  mcpUrl: string,
  intro: string,
): AgentSetupStep[] {
  const createKey: AgentSetupStep = {
    text: `${intro}${intro ? "create" : "Create"} an API key for your agent in Settings → Agents (Create key, with the scopes its work needs: read to read tasks, write to change them; recording its sessions needs neither), then, in the terminal you will launch the client from, read it into PROJECTS_TOKEN without echoing it (the command is for Bash or Zsh). The client reads the variable when it starts, so a client already running must be closed and launched again from that terminal. In Windows PowerShell, use the windowsCommand:`,
    command: KEY_READ_COMMAND.posix,
    windowsCommand: KEY_READ_COMMAND.windows,
  };
  // NOTE: a client that reads no environment variable (n8n, a hosted one) has no terminal to launch
  // from: it is handed the key and sends it as a header (Codex r11 on #1060).
  const createKeyForHeader: AgentSetupStep = {
    text: `${intro}${intro ? "create" : "Create"} an API key for your agent in Settings → Agents (Create key, with the scopes its work needs: read to read tasks, write to change them; recording its sessions needs neither).`,
  };
  if (client === "claude-code") {
    return [
      createKey,
      {
        text: "Register the server with the key, in single quotes so Claude Code reads the variable each time it connects:",
        command: `claude mcp add --transport http -s user projects ${mcpUrl} --header 'Authorization: Bearer \${PROJECTS_TOKEN}'`,
      },
      { text: HOOKS_STEP("projects") },
      { text: CLAUDE_TITLE_HOOK_STEP },
    ];
  }
  if (client === "codex") {
    return [
      createKey,
      {
        text: "Register the server with the key; Codex stores only the variable's name:",
        command: `codex mcp add projects --url ${mcpUrl} --bearer-token-env-var PROJECTS_TOKEN`,
      },
      {
        text: `${HOOKS_STEP("projects")} Then open /hooks in Codex and trust them.`,
      },
    ];
  }
  return [
    createKeyForHeader,
    {
      text: `Register the MCP server ${mcpUrl} in your client, sending the key as the header Authorization: Bearer <key>, and drop any setting that makes it sign in through the browser instead (Hermes's auth: oauth, say). If the client reads environment variables and you keep the key in PROJECTS_TOKEN, reference it in the header with that client's own syntax for a variable.`,
    },
  ];
}

export function agentSetupFor(
  client: AgentSetupClient,
  context: AgentSetupContext,
): AgentSetup {
  const { slug, clientRegistration, scopes } = context;
  // NOTE: one origin with no trailing slash for every address below (Codex r1 on #1058).
  const origin = context.origin.replace(/\/+$/, "");
  const mcpUrl = `${origin}/api/mcp`;
  const linkStep: AgentSetupStep = {
    text: "Your client has no hooks, so nothing links a session by itself: after working on tasks, call agent_session_link with client (your client's lowercase name), session (your session id), cwd (the folder you run in) and taskIds (the tasks you worked on). It works with any scope.",
  };
  const linkCheck = checkFor(scopes, "link");
  const hookCheck = checkFor(scopes, "hook");
  const otherHooksCheck = `${hookCheck} With agent_session_link instead: ${linkCheck.replace(/^Check: /, "")}`;
  // NOTE: every client by an API key: the whole answer with the sign-in off, and the keyPath with it on.
  const byKey = (intro: string): AgentSetup => {
    if (client === "no-hooks") {
      return {
        client,
        plugin: null,
        steps: [...keySteps(client, mcpUrl, intro), linkStep],
        check: keyCheckFor("link"),
      };
    }
    const steps = keySteps(client, mcpUrl, intro);
    if (client === "other-hooks") {
      steps.push(
        { text: HOOKS_STEP("the name you chose") },
        { text: COMMAND_HOOKS_STEP },
      );
      return {
        client,
        plugin: null,
        steps,
        check: `${keyCheckFor("hook")} With agent_session_link instead of the hooks: ${keyCheckFor("link").replace(/^Check, /, "")}`,
      };
    }
    return { client, plugin: null, steps, check: keyCheckFor("hook") };
  };
  // NOTE: a plugin installed before (before the sign-in failed, or before an operator turned the
  // registration off, which revokes no grant) keeps its server and hooks, so a client switching to a
  // key removes it first (Codex r8 and r15 on #1060).
  const withPluginRemoved = (steps: AgentSetupStep[]): AgentSetupStep[] => {
    if (client !== "claude-code" && client !== "codex") return steps;
    const remove = (client === "claude-code" ? claudeCodeSetup : codexSetup)(
      origin,
      slug,
    ).remove;
    const [createKey, ...rest] = steps;
    if (!createKey) return steps;
    return [
      createKey,
      {
        text: "If you already installed this instance's plugin, remove it before registering the server: its server and hooks would stay next to the one you add with the key.",
        command: remove,
      },
      ...rest,
    ];
  };
  if (!clientRegistration) {
    const off = byKey(NO_SIGN_IN);
    return { ...off, steps: withPluginRemoved(off.steps) };
  }
  const keyed = byKey("");
  const keyPath = {
    text: "If this client cannot sign in through a browser (it runs on a remote machine or a server, say), use these steps instead of the ones above: they connect it with an API key, without the plugin, and record its sessions too. Run the check that comes with them, not the one above.",
    steps: withPluginRemoved(keyed.steps),
    check: keyed.check,
  };
  const plugin = { slug, gitUrl: pluginGitUrl(origin) };
  if (client === "claude-code") {
    const c = claudeCodeSetup(origin, slug);
    return {
      client,
      plugin,
      steps: [
        {
          text: "Add this instance's plugin marketplace (a git repository the instance serves, public and read only):",
          command: c.addMarketplace,
        },
        {
          text: "Install the plugin. Its hooks send this server, after each call to one of its tools, the tool's name, arguments and answer, and with each message you send in any session, the session's id and the name you gave it (never the message), so the tasks it worked on show it by name:",
          command: c.install,
        },
        {
          text: `Restart Claude Code, run /mcp, pick the server ${claudeHookServer(slug)} and choose Authenticate. The browser opens ${origin}, where you pick which of your agents the client acts as.`,
          command: c.signIn,
        },
        {
          text: `Turn on updates, so a new hook reaches you by itself: in /plugin, open Marketplaces, pick ${slug} and choose Turn on auto-update. Or set it in ~/.claude/settings.json under extraKnownMarketplaces.${slug}, as "autoUpdate": true. To update by hand at any time, fetch the marketplace and swap the installed plugin, then restart Claude Code (in Windows PowerShell, the windowsCommand):`,
          command: c.update,
          windowsCommand: c.updateWindows,
        },
        {
          text: "If you registered this server by hand before (claude mcp add) or added the session hooks to ~/.claude/settings.json yourself, remove both: the plugin carries them, and keeping them shows every tool twice and runs the hooks twice.",
        },
      ],
      check: hookCheck,
      keyPath,
    };
  }
  if (client === "codex") {
    const c = codexSetup(origin, slug);
    return {
      client,
      plugin,
      steps: [
        {
          text: "Add this instance's plugin marketplace (a git repository the instance serves, public and read only):",
          command: c.addMarketplace,
        },
        { text: "Install the plugin:", command: c.install },
        {
          text: `Sign in: the browser opens ${origin}, where you pick which of your agents the client acts as.`,
          command: c.signIn,
        },
        {
          text: "Review the hooks once: open /hooks in Codex and trust every hook of the plugin. Codex asks again only when a hook changes, and an update that adds one (the change notices of fazer-ai/projects#1238 did) asks for this review once more. Never start Codex with --dangerously-bypass-hook-trust for this.",
        },
        {
          text: "Codex refreshes the marketplace when a session starts. To update by hand at any time:",
          command: c.update,
        },
        {
          text: "If you registered this server by hand before (codex mcp add) or saved the session hooks in ~/.codex/hooks.json yourself, remove both: the plugin carries them, and keeping them shows every tool twice and runs the hooks twice.",
        },
      ],
      check: hookCheck,
      keyPath,
    };
  }
  const register: AgentSetupStep = {
    text: `Register the MCP server ${mcpUrl} in your client, signing in through the browser.`,
  };
  if (client === "other-hooks") {
    return {
      client,
      plugin: null,
      steps: [
        register,
        { text: HOOKS_STEP("the name you chose") },
        { text: COMMAND_HOOKS_STEP },
      ],
      check: otherHooksCheck,
      keyPath,
    };
  }
  return {
    client,
    plugin: null,
    steps: [register, linkStep],
    check: linkCheck,
    keyPath,
  };
}
