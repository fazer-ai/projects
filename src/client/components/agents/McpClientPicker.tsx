import { MoreHorizontal } from "lucide-react";
import { type ComponentType, type SVGProps, useState } from "react";
import { useTranslation } from "react-i18next";
import { ConnectWithKeySteps } from "@/client/components/api-keys/ConnectWithKeySteps";
import { CopyButton } from "@/client/components/CopyButton";
import { AntigravityIcon } from "@/client/components/icons/AntigravityIcon";
import { ClaudeIcon } from "@/client/components/icons/ClaudeIcon";
import { CodexIcon } from "@/client/components/icons/CodexIcon";
import { CopilotIcon } from "@/client/components/icons/CopilotIcon";
import { CursorIcon } from "@/client/components/icons/CursorIcon";
import { HermesIcon } from "@/client/components/icons/HermesIcon";
import { agentInstructions } from "@/client/lib/agent-instructions";
import { MCP_SERVER_NAME, viewerIsWindows } from "@/client/lib/api-keys";
import {
  isMcpClientKind,
  MCP_CLIENTS,
  type McpClientKind,
  mcpInstallSnippet,
} from "@/client/lib/mcp-clients";
import { appHref, pageOrganizationSlug } from "@/client/lib/pageOrganization";
import { cn } from "@/client/lib/utils";
import {
  claudeCodeSetup,
  claudeHookServer,
  codexSetup,
} from "@/shared/agent-plugin";

// NOTE: the client this person uses, a per-viewer convenience, so browser storage is its home; every
// read and write is guarded because storage can be missing or throw (private windows, blocked site
// data). Ported from the template's picker (fullstack-master#286, fazer-ai/projects#821).
const STORAGE_KEY = "@app:mcp-client";

// NOTE: the guide's section on connecting a client, where the key path lives.
function mcpGuideUrl(language: string): string {
  return language.toLowerCase().startsWith("pt")
    ? "https://docs.fazer.ai/docs/projects/guides/agents-and-mcp"
    : "https://docs.fazer.ai/en/docs/projects/guides/agents-and-mcp";
}
const DEFAULT_CLIENT: McpClientKind = "claude";

function readStoredClient(): McpClientKind {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return isMcpClientKind(stored) ? stored : DEFAULT_CLIENT;
  } catch {
    return DEFAULT_CLIENT;
  }
}

function storeClient(kind: McpClientKind) {
  try {
    localStorage.setItem(STORAGE_KEY, kind);
  } catch {
    // NOTE: not remembered this time; the picker still works.
  }
}

// NOTE: brand marks follow the theme through `currentColor` where the brand allows it; Claude and
// Antigravity carry their own colors. "Other" is a neutral glyph.
export const MCP_CLIENT_ICONS: Record<
  McpClientKind,
  ComponentType<SVGProps<SVGSVGElement>>
> = {
  claude: ClaudeIcon,
  codex: CodexIcon,
  cursor: CursorIcon,
  copilot: CopilotIcon,
  antigravity: AntigravityIcon,
  hermes: HermesIcon,
  other: MoreHorizontal,
};

// NOTE: a plugin installed before keeps its server and hooks next to the one added with a key, so
// the key path removes it first (Codex r8 and r15 on #1060).
function RemovePluginStep({
  client,
  origin,
  slug,
}: {
  client: "claude" | "codex";
  origin: string;
  slug: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1.5">
      <p>
        {t(
          "mcp.connect.keyPathRemovePlugin",
          "If you already installed this instance's plugin, remove it first: its server and hooks would stay next to the one you add with the key.",
        )}
      </p>
      <Snippet
        code={
          (client === "claude" ? claudeCodeSetup : codexSetup)(origin, slug)
            .remove
        }
        label={t("mcp.copySnippet", "Copy command")}
      />
    </div>
  );
}

function Snippet({ code, label }: { code: string; label: string }) {
  return (
    <div className="flex items-start gap-2">
      <pre className="relative min-w-0 flex-1 overflow-x-auto rounded-md border border-border bg-bg-tertiary px-3 py-2 font-mono text-sm text-text-primary">
        {code}
      </pre>
      <CopyButton value={code} label={label} />
    </div>
  );
}

// NOTE: the connect screen's core: pick the client, copy what it takes to add this server. No secret:
// the browser opens this app and the consent screen asks which agent the client acts as.
// NOTE: fazer-ai/projects#1034 (docs/agent-plugin.md). Claude Code and Codex connect by installing
// this instance's plugin, which carries the MCP server, the hooks that link each session to the
// tasks it works on and a usage skill: the same steps `agent_setup` answers, from the same commands.
function PluginSteps({
  client,
  origin,
  slug,
}: {
  client: "claude" | "codex";
  origin: string;
  slug: string;
}) {
  const { t } = useTranslation();
  const commands =
    client === "claude"
      ? claudeCodeSetup(origin, slug)
      : codexSetup(origin, slug);
  const copy = t("mcp.copySnippet", "Copy command");
  // NOTE: fazer-ai/projects#1059: Windows PowerShell 5.1 has no `&&`, so a Windows viewer also gets
  // the form that runs there, next to the POSIX one that WSL and Git Bash need.
  const windows = viewerIsWindows();
  return (
    <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm text-text-secondary">
      <li>
        <div className="flex flex-col gap-1.5">
          <span>
            {t(
              "mcp.plugin.addMarketplace",
              "Add this instance's plugin marketplace. It brings the server, the hooks that link each session to the tasks it works on, and a skill:",
            )}
          </span>
          <Snippet code={commands.addMarketplace} label={copy} />
        </div>
      </li>
      <li>
        <div className="flex flex-col gap-1.5">
          <span>
            {client === "claude"
              ? t(
                  "mcp.plugin.claudeInstall",
                  "Install the plugin. Besides the tool calls it records, it sends this server, with each message you send in any session, the session's id and the name you gave it, never the message, so the tasks it worked on show it by name:",
                )
              : t("mcp.plugin.install", "Install the plugin:")}
          </span>
          <Snippet code={commands.install} label={copy} />
        </div>
      </li>
      {client === "claude" ? (
        <>
          <li>
            {t(
              "mcp.plugin.claudeSignIn",
              "Restart Claude Code, run /mcp, pick {{server}} and choose Authenticate: the browser opens here, and you choose which agent it acts as.",
              { server: claudeHookServer(slug) },
            )}
          </li>
          <li>
            {t(
              "mcp.plugin.claudeUpdates",
              "Turn on updates, so a new hook reaches you by itself: in /plugin, open Marketplaces, pick {{slug}} and choose Turn on auto-update.",
              { slug },
            )}
          </li>
          <li>
            <div className="flex flex-col gap-1.5">
              <span>
                {t(
                  "mcp.plugin.claudeUpdateByHand",
                  "To update by hand, fetch the marketplace and swap the installed plugin, then restart Claude Code:",
                )}
              </span>
              <Snippet code={commands.update} label={copy} />
              {windows ? (
                <>
                  <span>
                    {t(
                      "mcp.plugin.claudeUpdateWindows",
                      "In Windows PowerShell, run this instead:",
                    )}
                  </span>
                  <Snippet code={commands.updateWindows} label={copy} />
                </>
              ) : null}
            </div>
          </li>
        </>
      ) : (
        <>
          <li>
            <div className="flex flex-col gap-1.5">
              <span>
                {t(
                  "mcp.plugin.codexSignIn",
                  "Sign in: the browser opens here, and you choose which agent it acts as.",
                )}
              </span>
              <Snippet code={commands.signIn} label={copy} />
            </div>
          </li>
          <li>
            {t(
              "mcp.plugin.codexHooks",
              "Open /hooks in Codex and trust every hook of the plugin. Codex asks again only when a hook changes (an update that adds one asks once more), and updates the plugin when a session starts.",
            )}
          </li>
          <li>
            <div className="flex flex-col gap-1.5">
              <span>
                {t("mcp.plugin.codexUpdateByHand", "To update by hand:")}
              </span>
              <Snippet code={commands.update} label={copy} />
            </div>
          </li>
        </>
      )}
      <li>
        {t(
          "mcp.plugin.removeManual",
          "If you added this server or the session hooks by hand before, remove them: the plugin carries both, and keeping them shows every tool twice.",
        )}
      </li>
      <li>
        {t(
          "mcp.plugin.check",
          "Check: ask the agent to read a task (task_get), then open that task here: its Agent sessions section lists the session.",
        )}
      </li>
    </ol>
  );
}

export function McpClientPicker({
  url,
  clientRegistration = true,
  pluginSlug = "",
}: {
  url: string;
  // NOTE: this instance's plugin slug (`/auth/me`); empty, Claude Code and Codex fall back to the
  // plain `mcp add` command.
  pluginSlug?: string;
  // NOTE: MCP_DCR_ENABLED. Off, a new client cannot register itself, so its browser sign-in stops
  // before it opens; one an admin registered by hand still signs in. The card says so, pointing to
  // the guide's key path for the first kind.
  clientRegistration?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [selected, setSelected] = useState<McpClientKind>(readStoredClient);

  // NOTE: brand names are proper nouns and stay literal; only "Other" is translated.
  const labels: Record<McpClientKind, string> = {
    claude: "Claude Code",
    codex: "Codex",
    cursor: "Cursor",
    copilot: "GitHub Copilot",
    antigravity: "Antigravity",
    hermes: "Hermes",
    other: t("mcp.connect.other", "Other"),
  };

  const snippet = mcpInstallSnippet(selected, url);
  // NOTE: the key steps carry the Claude Code and Codex commands only, so another client (Cursor, for
  // one) is pointed to the guide instead of shown commands of a client it is not (verifier of #1059).
  const keyCommands = selected === "claude" || selected === "codex";
  const otherClientsGuideUrl = `${mcpGuideUrl(i18n.language)}${i18n.language.toLowerCase().startsWith("pt") ? "#outros-agentes-compatíveis-com-mcp" : "#other-mcp-compatible-agents"}`;
  const hooksGuideUrl = `${mcpGuideUrl(i18n.language)}${i18n.language.toLowerCase().startsWith("pt") ? "#configurar-os-hooks-à-mão" : "#set-up-the-hooks-by-hand"}`;
  const origin = url.replace(/\/api\/mcp$/, "");
  let location: string;
  if (snippet.location === "terminal") {
    location = t("mcp.connect.runInTerminal", "Run in your terminal");
  } else if (snippet.location === "client-config") {
    location = t(
      "mcp.connect.addToClientConfig",
      "Add to your client's MCP servers",
    );
  } else {
    location = t("mcp.connect.addToFile", "Add to {{file}}", {
      file: snippet.location,
    });
  }

  // NOTE: static t() per client (no dynamic keys), so extraction finds them.
  let nextStep: string;
  if (selected === "claude") {
    nextStep = t(
      "mcp.connect.claudeHint",
      "Then run /mcp inside Claude Code and pick Authenticate: the browser opens here, and you choose which agent it acts as.",
    );
  } else if (selected === "codex") {
    // NOTE: `codex mcp add` already opens the browser when the server offers OAuth (measured on
    // codex-cli 0.171.0); the login command is only for when it did not, or to sign in again.
    nextStep = t(
      "mcp.connect.codexHint",
      "The browser opens here, and you choose which agent it acts as. If it did not open, or to sign in again, run codex mcp login {{id}}.",
      { id: MCP_SERVER_NAME },
    );
  } else if (selected === "hermes") {
    // NOTE: login first, from its own terminal: on a first connection /reload-mcp alone bounds the
    // browser consent by the reload timeout.
    nextStep = t(
      "mcp.connect.hermesLoginHint",
      "Then run hermes mcp login {{id}} in a new terminal to sign in, and /reload-mcp in Hermes.",
      { id: MCP_SERVER_NAME },
    );
  } else {
    nextStep = t(
      "mcp.connect.genericHint",
      "On its first connection the client opens this app in your browser, and you choose which agent it acts as.",
    );
  }

  // NOTE: the card's main action: a short message the person pastes into the agent's conversation,
  // so the agent connects itself (src/client/lib/agent-instructions.ts).
  const instructions = agentInstructions(t, {
    client: selected,
    clientName:
      selected === "other"
        ? t("mcp.connect.yourClient", "your MCP client")
        : labels[selected],
    origin,
    pluginSlug,
    clientRegistration,
    snippet,
    windows: viewerIsWindows(),
    guideUrl: mcpGuideUrl(i18n.language),
    agentsUrl: `${origin}${appHref("/settings/agents")}`,
    organization: pageOrganizationSlug(),
    nextStep,
  });

  const select = (kind: McpClientKind) => {
    setSelected(kind);
    storeClient(kind);
  };

  return (
    <div className="flex flex-col gap-5">
      {/* NOTE: the tiles take the card's width, not the viewport's, since the sidebar's width is the
          person's; a narrow card wraps them (Codex r26 on #1060). */}
      <fieldset className="m-0 grid min-w-0 grid-cols-[repeat(auto-fit,minmax(calc(var(--spacing)*22),1fr))] gap-2 border-0 p-0">
        <legend className="sr-only">
          {t("mcp.connect.clientPicker", "MCP client")}
        </legend>
        {MCP_CLIENTS.map((kind) => {
          const Icon = MCP_CLIENT_ICONS[kind];
          const active = selected === kind;
          return (
            <button
              key={kind}
              type="button"
              onClick={() => select(kind)}
              aria-pressed={active}
              // NOTE: every tile the same size, whatever its name's length. The idle tiles stay at 65%
              // because the label is text: text-primary over the card measures 5.3:1 (light) and 7.7:1
              // (dark) there, AA for text; 40% fell to 2.5:1.
              className={cn(
                "flex h-20 w-full min-w-0 flex-col items-center justify-center gap-2 rounded-lg border px-1 transition-opacity focus:outline-none focus-visible:ring-2 focus-visible:ring-accent motion-reduce:transition-none",
                active
                  ? "border-border-hover bg-bg-hover opacity-100"
                  : "border-transparent opacity-65 hover:opacity-90",
              )}
            >
              <Icon
                className="h-7 w-7 shrink-0 text-text-primary"
                aria-hidden="true"
              />
              <span className="text-center text-xs leading-tight font-medium text-text-primary">
                {labels[kind]}
              </span>
            </button>
          );
        })}
      </fieldset>

      {/* NOTE: the main action sits beside what it does, naming the client picked above, so the
          picker, the text and the button read as one step. */}
      <div className="flex flex-col gap-3 rounded-lg border border-border bg-bg-tertiary p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-sm font-medium text-text-primary">
            {selected === "other"
              ? t(
                  "mcp.connect.pasteTitleOther",
                  "Paste the instructions into your agent's conversation",
                )
              : t(
                  "mcp.connect.pasteTitle",
                  "Paste the instructions into your conversation with {{client}}",
                  { client: labels[selected] },
                )}
          </p>
          <p className="text-sm text-text-secondary">
            {clientRegistration
              ? t(
                  "mcp.connect.pasteHint",
                  "It connects by itself and asks you only for what needs you, like signing in through the browser.",
                )
              : t(
                  "mcp.connect.registrationOffShort",
                  "It connects with a key and tells you how to create one: this server does not let new clients sign in through the browser.",
                )}
          </p>
        </div>
        <CopyButton
          // NOTE: a new client is a new message, so "Copied" never outlives it (Codex r25 on #1060).
          key={selected}
          variant="primary"
          value={instructions}
          label={t("mcp.connect.copyInstructions", "Copy instructions")}
          text={t("mcp.connect.copyInstructions", "Copy instructions")}
          className="shrink-0 justify-center max-sm:w-full"
        />
      </div>

      <details className="text-sm text-text-secondary">
        <summary className="cursor-pointer font-medium text-text-primary">
          {t("mcp.connect.manual", "Set it up by hand")}
        </summary>
        <div className="mt-3 flex flex-col gap-4">
          <div className="flex flex-col gap-1.5">
            <span>
              {t("mcp.connect.serverAddress", "The server's address:")}
            </span>
            <Snippet code={url} label={t("mcp.copyUrl", "Copy address")} />
          </div>
          {clientRegistration ? null : (
            <div
              role="note"
              className="flex flex-col gap-3 rounded-md border border-border bg-bg-tertiary px-3 py-2 text-sm text-text-primary"
            >
              <p>
                {t(
                  "mcp.connect.registrationOff",
                  "This server does not let new clients register themselves (MCP_DCR_ENABLED=false): a client without an ID registered by an admin cannot sign in through the browser. For one of those, connect with an agent's key:",
                )}
              </p>
              {keyCommands ? (
                <>
                  {pluginSlug ? (
                    <RemovePluginStep
                      client={selected === "claude" ? "claude" : "codex"}
                      origin={origin}
                      slug={pluginSlug}
                    />
                  ) : null}
                  <ConnectWithKeySteps origin={origin} keyFromCreate />
                </>
              ) : (
                // NOTE: the verifier of #1059 (battery 4): another client gets the header here too.
                <p>
                  {t(
                    "mcp.connect.keyPathOtherNote",
                    "Create a key for the agent with New key on this page and have the client send it in the header Authorization: Bearer <key>, instead of the browser sign-in below. A config below that sets auth: oauth (Hermes's) takes the header in its place. Its sessions are recorded as the steps below say.",
                  )}
                </p>
              )}
              <a
                href={mcpGuideUrl(i18n.language)}
                target="_blank"
                rel="noreferrer"
                className="self-start font-medium text-accent hover:underline"
              >
                {t("mcp.connect.registrationOffGuide", "see the guide")}
              </a>
            </div>
          )}

          {/* NOTE: the plugin's server signs in only through the browser, which a client cannot start
          with registration off (MCP_DCR_ENABLED=false), so then every client keeps its snippet and the
          note above points to the key (Codex r1 on #1058). */}
          {pluginSlug &&
          clientRegistration &&
          (selected === "claude" || selected === "codex") ? (
            <PluginSteps client={selected} origin={origin} slug={pluginSlug} />
          ) : (
            <div className="flex flex-col gap-2">
              {/* NOTE: with registration off, Claude Code and Codex connect by the key steps in the note
              above, and their browser sign-in command would register the same server a second way
              (Codex r6 on #1060). */}
              {clientRegistration || !keyCommands ? (
                <>
                  <p className="text-sm text-text-secondary">{location}</p>
                  <Snippet
                    code={snippet.code}
                    label={t("mcp.copySnippet", "Copy command")}
                  />
                  <p className="text-sm text-text-secondary">{nextStep}</p>
                </>
              ) : null}
              {/* NOTE: fazer-ai/projects#1034 (verifier of #1058): the same recording steps `agent_setup`
              answers for a client without plugins, in short. */}
              <ul className="flex list-disc flex-col gap-2 pl-5 text-sm text-text-secondary">
                <li>
                  {t(
                    "mcp.plugin.otherHooks",
                    "A client whose hooks can call MCP tools records its sessions with two hooks of type mcp_tool that call this server. On PostToolUse, matched by this server's tool names, it calls agent_session_touch with client (the client's lowercase name), session (session_id), cwd, tool (tool_name), input (tool_input) and response (tool_response). On SessionStart with the matcher compact, it calls agent_session_context with client and session. Check: ask the agent to read a task (task_get), then open that task here: its Agent sessions section lists the session.",
                  )}
                </li>
                <li>
                  {t(
                    "mcp.plugin.noHooks",
                    "A client without such hooks, or whose hooks only run shell commands, has the agent call agent_session_link after working on tasks, with client, session, cwd and taskIds. Any key works, read only too. Check: after agent_session_link, open one of those tasks here: its Agent sessions section lists the session.",
                  )}
                </li>
              </ul>
              <a
                href={hooksGuideUrl}
                target="_blank"
                rel="noreferrer"
                className="self-start text-sm font-medium text-accent hover:underline"
              >
                {t(
                  "mcp.plugin.hooksGuide",
                  "The guide has the exact hook blocks to adapt",
                )}
              </a>
            </div>
          )}

          {/* NOTE: fazer-ai/projects#1059: a client that cannot open a browser (a remote machine, a
          server) connects by a key, the keyPath `agent_setup` answers with the sign-in on. */}
          {clientRegistration && keyCommands ? (
            <details className="text-sm text-text-secondary">
              <summary className="cursor-pointer font-medium text-text-primary">
                {t(
                  "mcp.connect.keyPath",
                  "Can't sign in through a browser? Connect with a key",
                )}
              </summary>
              <div className="mt-2 flex flex-col gap-2">
                {/* NOTE: a plugin installed before the browser sign-in failed keeps its hooks calling a
                server this client is not signed in to (Codex r8 on #1060). */}
                {pluginSlug ? (
                  <RemovePluginStep
                    client={selected === "claude" ? "claude" : "codex"}
                    origin={origin}
                    slug={pluginSlug}
                  />
                ) : null}
                <ConnectWithKeySteps origin={origin} keyFromCreate />
                {/* NOTE: the plugin carries the session hooks, so a client connected by a key records its
                sessions only with them set up by hand (Codex r5 on #1060). */}
                <p>
                  {t(
                    "mcp.connect.keyPathHooks",
                    "The session hooks come with the plugin, so a client connected by a key records its sessions only with the hooks set up by hand.",
                  )}
                </p>
                <a
                  href={hooksGuideUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="self-start font-medium text-accent hover:underline"
                >
                  {t(
                    "mcp.plugin.hooksGuide",
                    "The guide has the exact hook blocks to adapt",
                  )}
                </a>
              </div>
            </details>
          ) : null}
          {/* NOTE: another client connected by a key sends it as a header, which the guide shows for
          each kind of client (Codex r6 on #1060). */}
          {clientRegistration && !keyCommands ? (
            <details className="text-sm text-text-secondary">
              <summary className="cursor-pointer font-medium text-text-primary">
                {t(
                  "mcp.connect.keyPath",
                  "Can't sign in through a browser? Connect with a key",
                )}
              </summary>
              <div className="mt-2 flex flex-col gap-2">
                <p>
                  {t(
                    "mcp.connect.keyPathOther",
                    "Create a key for the agent with New key on this page and have the client send it in the header Authorization: Bearer <key>. Its sessions are recorded as the steps above say: by hooks that can call MCP tools, or, with hooks that only run shell commands or none, by agent_session_link.",
                  )}
                </p>
                <a
                  href={otherClientsGuideUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="self-start font-medium text-accent hover:underline"
                >
                  {t("mcp.connect.registrationOffGuide", "see the guide")}
                </a>
              </div>
            </details>
          ) : null}
        </div>
      </details>
    </div>
  );
}
