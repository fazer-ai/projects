import type { TFunction } from "i18next";
import type { McpInstallSnippet } from "@/client/lib/mcp-clients";
import {
  CLAUDE_REMOVE_SERVER,
  CLAUDE_SHOW_SERVER,
  CODEX_REMOVE_SERVER,
  CODEX_SHOW_SERVER,
  claudeCodeSetup,
  claudeHookServer,
  claudeKeyCommand,
  claudeToolPrefix,
  codexKeyCommand,
  codexSetup,
  codexToolPrefix,
  HERMES_ENV_FILE,
  hermesKeyConfig,
  KEY_READ_COMMAND,
  MCP_TOKEN_ENV,
  manualServerHidesPlugin,
  SECOND_SERVER_NAME,
  SECOND_TOKEN_ENV,
} from "@/shared/agent-plugin";

// NOTE: fazer-ai/projects#1059. The message the connect card copies for a person to paste into their
// agent's conversation, in the language of the screen: only what connects the agent (the commands it
// runs and what it asks the person to do by hand), then whoami. The rest of the setup (the session
// hooks of a client without the plugin, the details of each step) is what the `agent_setup` tool
// answers, and the agent reads it once connected. The commands come from `src/shared/agent-plugin.ts`,
// the same ones the tool answers.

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
  // NOTE: the message of a key just created: it connects with that key, whatever the registration.
  keyCreated: boolean;
  // NOTE: the client's own command or config entry for the browser sign-in.
  snippet: McpInstallSnippet;
  // NOTE: Settings → Agents in the organization the card is in, absolute, so a key created from the
  // copied link opens that organization (Codex r17 on #1060).
  agentsUrl: string;
  // NOTE: the client's own next step after its snippet (Hermes's login and reload, Claude Code's /mcp).
  nextStep: string;
  // NOTE: the slug of the organization the card is in, null when the address names none (organization
  // 1); a sign-in can open another one (Codex r29 and r30 on #1060).
  organization: string | null;
}

const code = (command: string) => `\`${command}\``;
const fence = (code: string) => `\`\`\`\n${code}\n\`\`\``;

export function agentInstructions(
  t: TFunction,
  input: AgentInstructionsInput,
): string {
  const { client, clientName, pluginSlug, keyCreated } = input;
  const signIn = input.clientRegistration && !keyCreated;
  const origin = input.origin.replace(/\/+$/, "");
  const mcpUrl = `${origin}/api/mcp`;
  const plugin =
    pluginSlug && (client === "claude" || client === "codex")
      ? (client === "claude" ? claudeCodeSetup : codexSetup)(origin, pluginSlug)
      : null;
  const terminalClient = client === "claude" || client === "codex";
  const manualHidden =
    terminalClient && manualServerHidesPlugin(client, pluginSlug);

  const parts: string[] = [
    t(
      "agentInstructions.intro",
      "Connect yourself to fazer.ai projects ({{origin}}), where I keep my tasks, through its MCP server. Run the commands yourself and ask me only for what you cannot do.",
      { origin },
    ),
  ];
  const steps: string[] = [];
  // NOTE: a plain restart opens a new conversation, which has none of this message, so the restart
  // itself reopens this one, by its own id: the folder's latest may be another (fazer-ai/projects#1490).
  // Both clients put the id in the shell their commands run in (Claude Code 2.1.358, Codex 0.177.3).
  const [resumeCommand, resumeVariable, resumeLatest] =
    client === "codex"
      ? ["codex resume <id>", "CODEX_THREAD_ID", "codex resume --last"]
      : ["claude --resume <id>", "CLAUDE_CODE_SESSION_ID", "claude --continue"];
  const resumeHint = () =>
    t(
      "agentInstructions.resumeHint",
      "Give me that command ready, with your own session id in the place of <id>: it is in the {{variable}} variable of your shell. If you cannot find it, use {{latest}}.",
      { variable: resumeVariable, latest: resumeLatest },
    );

  const askWhich = () =>
    t(
      "agentInstructions.askWhich",
      "If there is none, go on. If there is one, tell me its address, ask me which of these two I want, and remove nothing before I answer:",
    );
  // NOTE: the same two ways `agent_setup` offers, before the key is read, since the old
  // server may expand the same variable. `header`: a client that is handed the key, with no variable
  // of ours in its steps. `signIn`: no key at all.
  const existingServer = (how: "key" | "header" | "signIn"): string => {
    const command =
      client === "claude"
        ? { show: CLAUDE_SHOW_SERVER, remove: CLAUDE_REMOVE_SERVER }
        : client === "codex"
          ? { show: CODEX_SHOW_SERVER, remove: CODEX_REMOVE_SERVER }
          : null;
    const names = { name: SECOND_SERVER_NAME, variable: SECOND_TOKEN_ENV };
    let keep: string;
    if (how === "key") {
      keep = t(
        "agentInstructions.serverKeep",
        "Keep it: in the steps below, change projects to another name, such as {{name}}, and PROJECTS_TOKEN to {{variable}}. With the same variable, the old server would receive the new key.",
        names,
      );
    } else if (how === "header") {
      keep = t(
        "agentInstructions.serverKeepHeader",
        "Keep it: give this one another name, such as {{name}}. If the client reads the key from a variable, use another variable too: with the same one, the old server would receive the new key.",
        names,
      );
    } else {
      keep = t(
        "agentInstructions.serverKeepName",
        "Keep it: in the steps below, change projects to another name, such as {{name}}.",
        names,
      );
    }
    return [
      t(
        "agentInstructions.serverExists",
        "See whether {{client}} already has a server named projects.",
        { client: clientName },
      ) + (command ? `\n\n${fence(command.show)}` : ""),
      askWhich(),
      `- ${
        command
          ? t(
              "agentInstructions.serverReplace",
              "Replace it: run {{remove}} and go on with the name projects.",
              { remove: code(command.remove) },
            )
          : t(
              "agentInstructions.serverReplaceConfig",
              "Replace it: take it out of the client's config and go on with the name projects.",
            )
      }\n- ${keep}`,
    ].join("\n\n");
  };

  if (!keyCreated && (!signIn || !plugin)) {
    // NOTE: turning the registration off cuts no connection made before it, so one that answers for
    // this organization stays, by a key or by a sign-in. The plugin's own path has its comparison of
    // the two, in the end. One for another organization stays too, and the steps add a second
    // (Claude r3 on #1492). `agent_setup` needs no scope, so it answers when whoami is refused.
    const anyOrganization = t(
      "agentInstructions.organizationIWant",
      "the one I want",
    );
    parts.push(
      t(
        "agentInstructions.alreadyConnected",
        "First: if you already have the tools of this server ({{origin}}), call whoami on them. If the organization is {{organization}}, you are connected: tell me which agent answered, keep that connection, skip the numbered steps, create no key and remove nothing, unless I ask for another agent. If whoami is refused because the credential has no read scope, call agent_setup: if it answers, ask me whether that connection is for {{organization}}, and keep it if it is. With another organization, or a credential with no scope left, follow the numbered steps.",
        {
          origin,
          organization: input.organization || anyOrganization,
        },
      ),
    );
  }
  if (signIn) {
    // NOTE: before any step, so a machine with no browser never installs a plugin it cannot sign in.
    parts.push(
      t(
        "agentInstructions.noBrowserNewKey",
        "If this machine has no browser for me to sign in, or {{client}} cannot sign in through the browser, stop here and ask me to create a key with New key in Settings → Agents ({{agentsUrl}}). That screen gives me other instructions to paste here, which connect you with the key.",
        { agentsUrl: input.agentsUrl, client: clientName },
      ),
    );
  }

  if (!signIn) {
    parts.push(
      keyCreated
        ? t(
            "agentInstructions.keyCreated",
            "You connect with an API key, which I have already created. Never ask me for it in this conversation.",
          )
        : t(
            "agentInstructions.keyOrOperatorId",
            "This server does not let a new client sign in through the browser, so you connect with an API key. The only exception is when the instance's operator has registered {{client}}: ask me whether it is my case, and if it is, tell me to ask the operator for its client ID, set it in {{client}} and sign in through the browser.",
            { client: clientName },
          ),
    );
    if (plugin) {
      steps.push(
        `${t("agentInstructions.removePlugin", "If this instance's plugin is installed, ask me whether to remove it: I keep it only if I still use its connection, as another agent or in another organization. If the command says it is not installed, go on:")}\n\n${fence(plugin.remove)}`,
      );
    }
    if (terminalClient) {
      steps.push(
        existingServer("key"),
        `${
          keyCreated
            ? t(
                "agentInstructions.askSavedKey",
                "Ask me to save the key in my password manager and to read it, without showing it, into the PROJECTS_TOKEN variable of the terminal that starts {{client}}. The variable ends with that terminal, and each new one needs this command and the same key again:",
                { client: clientName },
              )
            : t(
                "agentInstructions.askKey",
                "Ask me to create a key with New key in Settings → Agents ({{agentsUrl}}) and to keep it, without showing it, in the PROJECTS_TOKEN variable of the terminal that starts {{client}}. Tell me to save it in my password manager too: the variable ends with that terminal, and each new one needs this command and the same key again:",
                { agentsUrl: input.agentsUrl, client: clientName },
              )
        }\n\n${fence(KEY_READ_COMMAND.posix)}\n\n${
          // NOTE: always both forms: the client may run on another machine than the browser, and on
          // Windows it may be in WSL or Git Bash.
          t("agentInstructions.inPowerShell", "In Windows PowerShell:")
        }\n\n${fence(KEY_READ_COMMAND.windows)}`,
        `${t("agentInstructions.registerServer", "Register the server:")}\n\n${fence(
          client === "claude"
            ? claudeKeyCommand(mcpUrl)
            : codexKeyCommand(mcpUrl),
        )}`,
        `${t(
          "agentInstructions.restartFromTerminal",
          'Ask me to restart {{client}} from that terminal, in the same folder, with {{command}}, which reopens this conversation, and then to send you "continue".',
          { client: clientName, command: resumeCommand },
        )} ${resumeHint()}`,
      );
    } else if (client === "hermes") {
      steps.push(
        existingServer("key"),
        keyCreated
          ? t(
              "agentInstructions.hermesSavedKey",
              "Ask me to save the key in my password manager and to add it myself to {{file}}, in the line {{variable}}=<key>.",
              { file: HERMES_ENV_FILE, variable: MCP_TOKEN_ENV },
            )
          : t(
              "agentInstructions.hermesKey",
              "Ask me to create a key with New key in Settings → Agents ({{agentsUrl}}), save it in my password manager and add it myself to {{file}}, in the line {{variable}}=<key>. Never ask me for the key in this conversation.",
              {
                agentsUrl: input.agentsUrl,
                file: HERMES_ENV_FILE,
                variable: MCP_TOKEN_ENV,
              },
            ),
        `${t("agentInstructions.hermesKeyConfig", "Add the server to {{file}}:", { file: input.snippet.location })}\n\n${fence(hermesKeyConfig(mcpUrl))}`,
        t(
          "agentInstructions.hermesReload",
          'Ask me to run /reload-mcp and send you "continue".',
        ),
      );
    } else {
      // NOTE: a client with no launch terminal (a hosted one, n8n) takes the key as a header, so no
      // variable and no restart (Codex r17 on #1060), and the person pastes it into the client, never into
      // the conversation (Codex r20).
      steps.push(
        existingServer("header"),
        keyCreated
          ? t(
              "agentInstructions.saveKey",
              "Ask me to save the key in my password manager.",
            )
          : t(
              "agentInstructions.askKeyHeader",
              "Ask me to create a key with New key in Settings → Agents ({{agentsUrl}}) and to save it in my password manager.",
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
      `${t(
        "agentInstructions.claudeSignIn",
        'Ask me to restart Claude Code in the same folder with {{command}}, which reopens this conversation, then run /mcp, pick {{server}} and choose Authenticate: I sign in through the browser and pick which agent you act as. Then I send you "continue".',
        { server: claudeHookServer(pluginSlug), command: resumeCommand },
      )} ${resumeHint()}`,
    );
  } else if (plugin && client === "codex") {
    if (manualHidden) {
      steps.push(
        [
          `${t("agentInstructions.codexSameName", "See whether a server named projects was added to Codex by hand. The plugin's has the same name, and Codex would use the one added by hand:")}\n\n${fence(CODEX_SHOW_SERVER)}`,
          askWhich(),
          `- ${t("agentInstructions.sameNameReplace", "Replace it: run {{remove}}.", { remove: code(CODEX_REMOVE_SERVER) })}\n- ${t("agentInstructions.sameNameKeep", "Keep it: add it again under another name, such as {{name}}, and then run {{remove}}.", { name: SECOND_SERVER_NAME, remove: code(CODEX_REMOVE_SERVER) })}`,
        ].join("\n\n"),
      );
    }
    steps.push(
      `${t("agentInstructions.installPlugin", "Install this instance's plugin, which brings the server and the hooks that record your sessions on the tasks:")}\n\n${fence(`${plugin.addMarketplace}\n${plugin.install}`)}`,
      `${t("agentInstructions.codexSignIn", "Run this to open the browser, where I sign in and pick which agent you act as:")}\n\n${fence(plugin.signIn)}`,
      // NOTE: a running conversation keeps the tools it started with, so the plugin's server answers
      // only after a restart (Codex r25 on #1060).
      `${t(
        "agentInstructions.codexTrustHooks",
        'Ask me to restart Codex in the same folder with {{command}}, which reopens this conversation with the plugin loaded, then open /hooks, trust every hook of the plugin and send you "continue".',
        { command: resumeCommand },
      )} ${resumeHint()}`,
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
      existingServer("signIn"),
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
      "Once connected, call whoami on the server you just added and tell me which agent and which organization you are connected as. If the key has no read scope, whoami refuses: call agent_setup instead, which needs no scope, and tell me only that the connection works, since the agent cannot be checked without read.",
    ),
  );
  // NOTE: a manual connection is removed only after the plugin's identity is confirmed, so a sign-in
  // that fails or lands in another organization leaves the working one in place (Codex r21 and r31).
  const removeManual = () =>
    t(
      "agentInstructions.removeManual",
      "If this server was also added to {{client}} by hand before, compare its whoami with the plugin's ({{tool}}). Only when both answer with the same agent and organization, remove the one added by hand and its session hooks: the plugin brings both. In any other case, keep it and tell me.",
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
  if (plugin && signIn) {
    parts.push(
      manualHidden
        ? t(
            "agentInstructions.removeManualHooks",
            "If I added the session hooks to {{file}} by hand, remove them: the plugin brings its own, and each one would run twice.",
            { file: "~/.codex/hooks.json" },
          )
        : removeManual(),
    );
    parts.push(
      `${t("agentInstructions.signInFailed", "If the browser sign-in fails and we go on with a key, first remove the plugin, whose hooks would keep calling the server with no sign-in:")}\n\n${fence(plugin.remove)}`,
    );
  }

  // NOTE: the plugin carries the hooks; without it, `agent_setup` says how to record sessions, by the
  // client's hooks or, with none, by agent_session_link (Codex r17 on #1060).
  if (!plugin || !signIn) {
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
  return `${parts.join("\n\n")}\n`;
}
