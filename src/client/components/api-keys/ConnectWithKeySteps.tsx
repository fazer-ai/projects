import { useTranslation } from "react-i18next";
import { AgentClientIcon } from "@/client/components/agents/AgentClientIcon";
import { CopyField } from "@/client/components/CopyField";
import {
  mcpAddCommand,
  mcpCodexAddCommand,
  mcpTokenPromptCommand,
  mcpTokenPromptCommandWindows,
  mcpTokenSecretManagerCommand,
  viewerIsWindows,
} from "@/client/lib/api-keys";

interface ConnectWithKeyStepsProps {
  origin: string;
  // NOTE: true on the screen that has just shown a new token, which offers to set the variable by
  // pasting it; otherwise the variable comes from a secret manager.
  freshKey?: boolean;
  // NOTE: fazer-ai/projects#1059: the connect card, where no key is on screen yet: the same prompt
  // commands as a fresh key, told to paste the key Create key shows.
  keyFromCreate?: boolean;
}

// How to connect Claude Code or Codex to this app's MCP server with an agent's key: set
// PROJECTS_TOKEN, then add the server with a command that references it. No command ever carries the
// key (fazer-ai/projects#181); Codex joined Claude Code here in fazer-ai/projects#821.
export function ConnectWithKeySteps({
  origin,
  freshKey = false,
  keyFromCreate = false,
}: ConnectWithKeyStepsProps) {
  const { t } = useTranslation();
  const prompt = freshKey || keyFromCreate;
  let setTokenText: string;
  if (keyFromCreate) {
    setTokenText = t(
      "apiKeys.setTokenFromCreate",
      "Create a key for the agent with New key on this page. Then, in the Bash or Zsh shell that will start Claude Code or Codex, run this, paste the key and press Enter. It is not shown and stays out of the shell history. A client already running must be closed and started again from that shell.",
    );
  } else if (freshKey) {
    setTokenText = t(
      "apiKeys.setTokenPrompt",
      "In the Bash or Zsh shell that will start Claude Code or Codex, run this, paste the token above and press Enter. It is not shown and stays out of the shell history. For new shells, keep the token in a secret manager and export it from there.",
    );
  } else {
    setTokenText = t(
      "apiKeys.setTokenSecretManager",
      "In the shell that starts Claude Code or Codex, set PROJECTS_TOKEN from your secret manager, for example in your shell profile:",
    );
  }
  return (
    <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm text-text-secondary">
      <li>
        <div className="flex flex-col gap-1.5">
          <span>{setTokenText}</span>
          <CopyField
            value={
              prompt ? mcpTokenPromptCommand() : mcpTokenSecretManagerCommand()
            }
            copyLabel={t(
              "apiKeys.copyVariableCommand",
              "Copy variable command",
            )}
          />
          {prompt && viewerIsWindows() ? (
            <>
              <span>
                {t(
                  "apiKeys.setTokenPromptWindows",
                  "In Windows PowerShell, run this instead. It sets PROJECTS_TOKEN for this window only:",
                )}
              </span>
              <CopyField
                value={mcpTokenPromptCommandWindows()}
                copyLabel={t(
                  "apiKeys.copyVariableCommandWindows",
                  "Copy PowerShell variable command",
                )}
              />
            </>
          ) : null}
        </div>
      </li>
      <li>
        <div className="flex flex-col gap-1.5">
          <span>
            {t(
              "apiKeys.addServerClient",
              "Add the server to your client. The command carries no key: the client reads PROJECTS_TOKEN every time it connects, so the key is never written to its config.",
            )}
          </span>
          {(
            [
              [
                "claude-code",
                "Claude Code",
                mcpAddCommand(origin),
                t("apiKeys.copyClaudeCommand", "Copy Claude Code command"),
              ],
              [
                "codex",
                "Codex",
                mcpCodexAddCommand(origin),
                t("apiKeys.copyCodexCommand", "Copy Codex command"),
              ],
            ] as const
          ).map(([client, name, command, copyLabel]) => (
            <div key={client} className="flex flex-col gap-1">
              <span className="inline-flex items-center gap-2 font-medium text-text-primary">
                <AgentClientIcon client={client} />
                {name}
              </span>
              <CopyField value={command} copyLabel={copyLabel} />
            </div>
          ))}
        </div>
      </li>
    </ol>
  );
}
