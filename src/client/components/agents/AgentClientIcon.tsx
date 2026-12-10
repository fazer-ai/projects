import { Bot } from "lucide-react";
import type { ComponentType, SVGProps } from "react";
import { ClaudeIcon } from "@/client/components/icons/ClaudeIcon";
import { CodexIcon } from "@/client/components/icons/CodexIcon";
import { cn } from "@/client/lib/utils";

// NOTE: the client's own mark, by the name a session's hook sends (`claude-code`, `codex`), the same
// marks the connect screen's picker shows (fazer-ai/projects#821). Any other client, and the "other
// clients" row of the resume commands, is a neutral bot.
const MARKS = new Map<
  string,
  { mark: string; Icon: ComponentType<SVGProps<SVGSVGElement>> }
>([
  ["claude-code", { mark: "claude", Icon: ClaudeIcon }],
  ["codex", { mark: "codex", Icon: CodexIcon }],
]);

export function AgentClientIcon({
  client,
  className,
}: {
  client: string;
  className?: string;
}) {
  const { mark, Icon } = MARKS.get(client) ?? { mark: "generic", Icon: Bot };
  return (
    <Icon
      className={cn("h-4 w-4 shrink-0 text-text-primary", className)}
      aria-hidden="true"
      data-client-icon={client}
      data-client-mark={mark}
    />
  );
}
