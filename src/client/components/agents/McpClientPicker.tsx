import { MoreHorizontal } from "lucide-react";
import { type ComponentType, type SVGProps, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  type McpServerDetails,
  PasteInstructions,
  useMcpClientLabels,
} from "@/client/components/agents/PasteInstructions";
import { AntigravityIcon } from "@/client/components/icons/AntigravityIcon";
import { ClaudeIcon } from "@/client/components/icons/ClaudeIcon";
import { CodexIcon } from "@/client/components/icons/CodexIcon";
import { CopilotIcon } from "@/client/components/icons/CopilotIcon";
import { CursorIcon } from "@/client/components/icons/CursorIcon";
import { HermesIcon } from "@/client/components/icons/HermesIcon";
import {
  MCP_CLIENTS,
  type McpClientKind,
  readStoredMcpClient,
  storeMcpClient,
} from "@/client/lib/mcp-clients";
import { cn } from "@/client/lib/utils";

// NOTE: brand marks follow the theme through `currentColor` where the brand allows it; Claude and
// Antigravity carry their own colors. "Other" is a neutral glyph.
const MCP_CLIENT_ICONS: Record<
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

// NOTE: the connect screen: pick the client, copy the message, paste it into the agent's
// conversation. No secret: the agent opens this app in the browser, and the consent screen asks which
// agent the client acts as. Ported from the template's picker (fullstack-master#286, #821 here).
export function McpClientPicker(server: McpServerDetails) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<McpClientKind>(readStoredMcpClient);
  const labels = useMcpClientLabels();

  const select = (kind: McpClientKind) => {
    setSelected(kind);
    storeMcpClient(kind);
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

      <PasteInstructions client={selected} {...server} />
    </div>
  );
}
