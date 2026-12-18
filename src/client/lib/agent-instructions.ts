import type { TFunction } from "i18next";
import type { McpInstallSnippet } from "@/client/lib/mcp-clients";
import {
  claudeCodeSetup,
  claudeHookServer,
  claudeToolPrefix,
  codexSetup,
  codexToolPrefix,
  KEY_READ_COMMAND,
} from "@/shared/agent-plugin";

// NOTE: fazer-ai/projects#1059. The message the connect card copies for a person to paste into their
// agent's conversation, in the language of the screen: only what connects the agent (the commands it
// runs and what it asks the person to do by hand), then whoami. The rest of the setup (the session
// hooks of a client without the plugin, the details of each step) is what the `agent_setup` tool
// answers, and the agent reads it once connected. The commands come from `src/shared/agent-plugin.ts`,
// the same ones the screen and the tool show.

export type InstructionsClient =
  | "claude"
  | "codex"
  | "cursor"
  | "copilot"
  | "antigravity"
  | "hermes"
  | "other";

export interface AgentInstructionsInput {
  client: InstructionsClient;
  // NOTE: the client's name as the card shows it ("your MCP client" for Other).
  clientName: string;
  origin: string;
  // NOTE: this instance's plugin slug; empty, Claude Code and Codex register the server like any client.
  pluginSlug: string;
  // NOTE: MCP_DCR_ENABLED. Off, every client connects with a key.
  clientRegistration: boolean;
  // NOTE: the client's own command or config entry for the browser sign-in.
  snippet: McpInstallSnippet;
  windows: boolean;
  // NOTE: the Agents and MCP guide in the screen's language, where the key path is.
  guideUrl: string;
  // NOTE: Settings → Agents in the organization the card is in, absolute, so a key created from the
  // copied link opens that organization (Codex r17 on #1060).
  agentsUrl: string;
  // NOTE: the client's own next step after its snippet (Hermes's login and reload, Claude Code's /mcp),
  // the one the manual section shows.
  nextStep: string;
  // NOTE: the slug of the organization the card is in, null when the address names none (organization
  // 1); a sign-in can open another one (Codex r29 and r30 on #1060).
  organization: string | null;
}

const fence = (code: string) => `\`\`\`\n${code}\n\`\`\``;

export function agentInstructions(
  t: TFunction,
  input: AgentInstructionsInput,
): string {
  const { client, clientName, pluginSlug, clientRegistration, windows } = input;
  const origin = input.origin.replace(/\/+$/, "");
  const mcpUrl = `${origin}/api/mcp`;
  const plugin =
    pluginSlug && (client === "claude" || client === "codex")
      ? (client === "claude" ? claudeCodeSetup : codexSetup)(origin, pluginSlug)
      : null;
  const terminalClient = client === "claude" || client === "codex";

  const parts: string[] = [
    t(
      "agentInstructions.intro",
      "Connect yourself to fazer.ai projects ({{origin}}), where I keep my tasks, through its MCP server. Run the commands yourself and ask me only for what you cannot do.",
      { origin },
    ),
  ];
  const steps: string[] = [];
  // NOTE: a plain restart opens a new conversation, which has none of this message, so the restart
  // itself reopens this one: from the same folder it is the latest (Codex r23 and r24 on #1060).
  const resumeCommand =
    client === "codex" ? "codex resume --last" : "claude --continue";

  if (!clientRegistration) {
    parts.push(
      t(
        "agentInstructions.keyOnly",
        "This server does not allow signing in through the browser, so you connect with an API key.",
      ),
    );
    if (plugin) {
      steps.push(
        `${t("agentInstructions.removePlugin", "If this instance's plugin is installed, remove it:")}\n\n${fence(plugin.remove)}`,
      );
    }
    if (terminalClient) {
      steps.push(
        `${t(
          "agentInstructions.askKey",
          "Ask me to create a key with New key in Settings → Agents ({{agentsUrl}}) and to keep it, without showing it, in the PROJECTS_TOKEN variable of the terminal that starts {{client}}:",
          { agentsUrl: input.agentsUrl, client: clientName },
        )}\n\n${fence(KEY_READ_COMMAND.posix)}${
          // NOTE: a Windows viewer may run the client in WSL or Git Bash, so both forms (Codex r20).
          windows
            ? `\n\n${t("agentInstructions.inPowerShell", "In Windows PowerShell:")}\n\n${fence(KEY_READ_COMMAND.windows)}`
            : ""
        }`,
        `${t("agentInstructions.registerServer", "Register the server:")}\n\n${fence(
          client === "claude"
            ? `claude mcp add --transport http -s user projects ${mcpUrl} --header 'Authorization: Bearer \${PROJECTS_TOKEN}'`
            : `codex mcp add projects --url ${mcpUrl} --bearer-token-env-var PROJECTS_TOKEN`,
        )}`,
        t(
          "agentInstructions.restartFromTerminal",
          'Ask me to restart {{client}} from that terminal, in the same folder, with {{command}}, which reopens this conversation, and then to send you "continue".',
          { client: clientName, command: resumeCommand },
        ),
      );
    } else {
      // NOTE: a client with no launch terminal (a hosted one, n8n) takes the key as a header, so no
      // variable and no restart (Codex r17 on #1060), and the person pastes it into the client, never into
      // the conversation (Codex r20).
      steps.push(
        t(
          "agentInstructions.askKeyHeader",
          "Ask me to create a key with New key in Settings → Agents ({{agentsUrl}}).",
          { agentsUrl: input.agentsUrl },
        ),
        t(
          "agentInstructions.registerWithHeader",
          "Register the server {{url}} in {{client}} with the header Authorization: Bearer, and drop any browser sign-in setting (such as auth: oauth). Never ask me for the key in this conversation: leave its place empty and tell me where to paste it in {{client}} (its credential field, or an environment variable if it reads one).",
          { url: mcpUrl, client: clientName },
        ),
        // NOTE: a running client does not load a server added to its config by itself (Hermes reads
        // it on /reload-mcp), so whoami below would not find it; a hosted one picks it up on its next run and
        // needs no restart (Codex r18 and r19 on #1060).
        t(
          "agentInstructions.reloadClient",
          "If the new server does not show up in {{client}} by itself, load it (in Hermes, /reload-mcp), or ask me to restart {{client}} only if nothing else loads it.",
          { client: clientName },
        ),
        // NOTE: a step the person does by hand starts no turn, so they send one (Codex r27 on #1060).
        t(
          "agentInstructions.sendContinue",
          'If I do any of this by hand, ask me to come back to this conversation and send you "continue" once it is done.',
        ),
      );
    }
  } else if (plugin && client === "claude") {
    steps.push(
      // NOTE: the per-message title hook is said before the install, as the manual steps do (Codex r17).
      `${t("agentInstructions.claudeInstallPlugin", "Install this instance's plugin, which brings the server and the hooks that record your sessions on the tasks. Tell me first that, with each message I send in any session, its hooks send the server the session's id and name, never the message:")}\n\n${fence(`${plugin.addMarketplace}\n${plugin.install}`)}`,
      t(
        "agentInstructions.claudeSignIn",
        'Ask me to restart Claude Code in the same folder with {{command}}, which reopens this conversation, then run /mcp, pick {{server}} and choose Authenticate: I sign in through the browser and pick which agent you act as. Then I send you "continue".',
        { server: claudeHookServer(pluginSlug), command: resumeCommand },
      ),
    );
  } else if (plugin && client === "codex") {
    steps.push(
      `${t("agentInstructions.installPlugin", "Install this instance's plugin, which brings the server and the hooks that record your sessions on the tasks:")}\n\n${fence(`${plugin.addMarketplace}\n${plugin.install}`)}`,
      `${t("agentInstructions.codexSignIn", "Run this to open the browser, where I sign in and pick which agent you act as:")}\n\n${fence(plugin.signIn)}`,
      // NOTE: a running conversation keeps the tools it started with, so the plugin's server answers
      // only after a restart (Codex r25 on #1060).
      t(
        "agentInstructions.codexTrustHooks",
        'Ask me to restart Codex in the same folder with {{command}}, which reopens this conversation with the plugin loaded, then open /hooks, trust every hook of the plugin and send you "continue".',
        { command: resumeCommand },
      ),
    );
  } else {
    let where: string;
    if (input.snippet.location === "terminal") {
      where = t("agentInstructions.whereTerminal", "in the terminal");
    } else if (input.snippet.location === "client-config") {
      where = t("agentInstructions.whereConfig", "in the client's MCP servers");
    } else {
      where = t("agentInstructions.whereFile", "in {{file}}", {
        file: input.snippet.location,
      });
    }
    steps.push(
      `${t("agentInstructions.addServer", "Add the server to {{client}} ({{where}}):", { client: clientName, where })}\n\n${fence(input.snippet.code)}`,
      input.nextStep,
      t(
        "agentInstructions.sendContinue",
        'If I do any of this by hand, ask me to come back to this conversation and send you "continue" once it is done.',
      ),
    );
  }

  parts.push(steps.map((step, index) => `${index + 1}. ${step}`).join("\n\n"));
  parts.push(
    // NOTE: the organization too, since a sign-in can open another organization than the page's
    // (Codex r29 on #1060).
    t(
      "agentInstructions.whoami",
      "Once connected, call whoami and tell me which agent and which organization you are connected as. If the key has no read scope, whoami refuses: call agent_setup instead, which needs no scope, and tell me only that the connection works, since the agent cannot be checked without read.",
    ),
  );
  // NOTE: a manual connection is removed only after the plugin's identity is confirmed, so a sign-in
  // that fails or lands in another organization leaves the working one in place (Codex r21 and r31).
  const removeManual = () =>
    t(
      "agentInstructions.removeManual",
      "Only after the plugin's own whoami ({{tool}}) confirms the agent and the organization, if this server or its session hooks were added to {{client}} by hand before, remove them: the plugin brings both. If that tool cannot confirm them, keep them.",
      {
        client: clientName,
        // NOTE: the plugin's own tool, since a manual server answers whoami too (Codex r32 on #1060).
        tool: `${(client === "claude" ? claudeToolPrefix : codexToolPrefix)(input.pluginSlug)}whoami`,
      },
    );
  if (input.organization) {
    parts.push(
      t(
        "agentInstructions.checkOrganization",
        "The organization must be {{slug}}: if whoami shows another one, stop and tell me, since you would act there.",
        { slug: input.organization },
      ),
    );
  }
  if (plugin && clientRegistration) parts.push(removeManual());

  // NOTE: the plugin carries the hooks; without it, `agent_setup` says how to record sessions, by the
  // client's hooks or, with none, by agent_session_link (Codex r17 on #1060).
  if (!plugin || !clientRegistration) {
    if (terminalClient) {
      parts.push(
        t(
          "agentInstructions.hooks",
          'Then call the agent_setup tool with client "{{setupClient}}" and set up only what it says to record your sessions on the tasks: the connection is already done.',
          { setupClient: client === "claude" ? "claude-code" : "codex" },
        ),
      );
    } else {
      parts.push(
        t(
          "agentInstructions.hooksOther",
          'Then call the agent_setup tool with client "other-hooks" if {{client}} has hooks, or "no-hooks" if it has none, and set up only what it says to record your sessions on the tasks: the connection is already done.',
          { client: clientName },
        ),
      );
    }
  }
  if (clientRegistration) {
    parts.push(
      t(
        "agentInstructions.noBrowser",
        "If this machine has no browser for me to sign in, or {{client}} cannot sign in through the browser, tell me: we connect with a key instead, as the guide explains: {{guide}}",
        { guide: input.guideUrl, client: clientName },
      ),
    );
  }
  return `${parts.join("\n\n")}\n`;
}
