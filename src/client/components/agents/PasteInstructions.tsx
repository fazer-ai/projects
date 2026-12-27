import { useTranslation } from "react-i18next";
import { CopyButton } from "@/client/components/CopyButton";
import { agentInstructions } from "@/client/lib/agent-instructions";
import {
  type McpClientKind,
  mcpInstallSnippet,
} from "@/client/lib/mcp-clients";
import { appUrl, pageOrganizationSlug } from "@/client/lib/pageOrganization";
import { MCP_SERVER_NAME } from "@/shared/agent-plugin";

export interface McpServerDetails {
  // NOTE: the MCP endpoint, on the server's own address.
  url: string;
  // NOTE: this instance's plugin slug (`/auth/me`); empty, Claude Code and Codex fall back to the
  // plain `mcp add` command.
  pluginSlug?: string;
  // NOTE: MCP_DCR_ENABLED. Off, a new client cannot sign in through the browser, so the message
  // connects it with a key.
  clientRegistration?: boolean;
}

// NOTE: brand names are proper nouns and stay literal; only "Other" is translated.
export function useMcpClientLabels(): Record<McpClientKind, string> {
  const { t } = useTranslation();
  return {
    claude: "Claude Code",
    codex: "Codex",
    cursor: "Cursor",
    copilot: "GitHub Copilot",
    antigravity: "Antigravity",
    hermes: "Hermes",
    other: t("mcp.connect.other", "Other"),
  };
}

function guideUrl(language: string): string {
  return language.toLowerCase().startsWith("pt")
    ? "https://docs.fazer.ai/docs/projects/guides/agents-and-mcp"
    : "https://docs.fazer.ai/en/docs/projects/guides/agents-and-mcp";
}

// NOTE: the whole of what a person sees to connect an agent: one message to copy, and one line for
// who prefers to do it by hand (on the card only, which is behind the screen of a new key). Every step, case and command is the agent's to read, in the message
// (src/client/lib/agent-instructions.ts) and in the `agent_setup` tool, never on the screen.
export function PasteInstructions({
  client,
  url,
  pluginSlug = "",
  clientRegistration = true,
  keyCreated = false,
}: McpServerDetails & {
  client: McpClientKind;
  // NOTE: the screen of a key just created: the message connects with that key, and never carries it.
  keyCreated?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const labels = useMcpClientLabels();

  // NOTE: static t() per client (no dynamic keys), so extraction finds them.
  let nextStep: string;
  if (client === "claude") {
    nextStep = t(
      "mcp.connect.claudeHint",
      "Then run /mcp inside Claude Code and pick Authenticate: the browser opens here, and you choose which agent it acts as.",
    );
  } else if (client === "codex") {
    // NOTE: `codex mcp add` already opens the browser when the server offers OAuth (measured on
    // codex-cli 0.171.0); the login command is only for when it did not, or to sign in again.
    nextStep = t(
      "mcp.connect.codexHint",
      "The browser opens here, and you choose which agent it acts as. If it did not open, or to sign in again, run codex mcp login {{id}}.",
      { id: MCP_SERVER_NAME },
    );
  } else if (client === "hermes") {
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

  const instructions = agentInstructions(t, {
    client,
    clientName:
      client === "other"
        ? t("mcp.connect.yourClient", "your MCP client")
        : labels[client],
    origin: url.replace(/\/api\/mcp$/, ""),
    pluginSlug,
    clientRegistration,
    keyCreated,
    snippet: mcpInstallSnippet(client, url),
    // NOTE: the host the person is on, where their session is, not the configured one: they differ
    // while the app answers on two (docs/mcp.md, "Two addresses at once").
    agentsUrl: appUrl("/settings/agents"),
    organization: pageOrganizationSlug(),
    nextStep,
  });

  let hint: string;
  if (keyCreated) {
    hint = t(
      "mcp.connect.keyCreatedHint",
      "They do not carry the key: the agent tells you where to paste it.",
    );
  } else if (clientRegistration) {
    hint = t(
      "mcp.connect.pasteHint",
      "It connects by itself and asks you only for what needs you, like signing in through the browser.",
    );
  } else {
    hint = t(
      "mcp.connect.registrationOffShort",
      "It connects with a key and tells you how to create one: this server does not let new clients sign in through the browser.",
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {/* NOTE: the main action sits beside what it does, naming the client picked above, so the
          picker, the text and the button read as one step. */}
      <div className="flex flex-col gap-3 rounded-lg border border-border bg-bg-tertiary p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-sm font-medium text-text-primary">
            {client === "other"
              ? t(
                  "mcp.connect.pasteTitleOther",
                  "Paste the instructions into your agent's conversation",
                )
              : t(
                  "mcp.connect.pasteTitle",
                  "Paste the instructions into your conversation with {{client}}",
                  { client: labels[client] },
                )}
          </p>
          <p className="text-sm text-text-secondary">{hint}</p>
        </div>
        <CopyButton
          // NOTE: a new client is a new message, so "Copied" never outlives it (Codex r25 on #1060).
          key={client}
          variant="primary"
          value={instructions}
          label={t("mcp.connect.copyInstructions", "Copy instructions")}
          text={t("mcp.connect.copyInstructions", "Copy instructions")}
          className="shrink-0 justify-center max-sm:w-full"
        />
      </div>
      {keyCreated ? null : (
        <p className="text-sm text-text-muted">
          {t("mcp.connect.byHand", "To set it up by hand, use the address")}{" "}
          <code className="break-all font-mono text-text-secondary">{url}</code>{" "}
          <a
            href={guideUrl(i18n.language)}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-accent hover:underline"
          >
            {t("mcp.connect.seeGuide", "See the guide")}
          </a>
        </p>
      )}
    </div>
  );
}
