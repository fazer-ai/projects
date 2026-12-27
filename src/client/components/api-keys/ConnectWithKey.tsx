import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  type McpServerDetails,
  PasteInstructions,
  useMcpClientLabels,
} from "@/client/components/agents/PasteInstructions";
import { FormField } from "@/client/components/FormField";
import { Select } from "@/client/components/Select";
import {
  MCP_CLIENTS,
  type McpClientKind,
  readStoredMcpClient,
} from "@/client/lib/mcp-clients";

// NOTE: on the screen of a key just created: the same message the connect card copies, for this key.
// It starts on the client picked in that card.
export function ConnectWithKey(server: McpServerDetails) {
  const { t } = useTranslation();
  const labels = useMcpClientLabels();
  const [client, setClient] = useState<McpClientKind>(readStoredMcpClient);
  return (
    <div className="flex flex-col gap-3">
      <FormField
        label={t("apiKeys.connectWithKey", "Connect an agent with this key")}
      >
        <Select
          value={client}
          onChange={(e) => setClient(e.target.value as McpClientKind)}
        >
          {MCP_CLIENTS.map((kind) => (
            <option key={kind} value={kind}>
              {labels[kind]}
            </option>
          ))}
        </Select>
      </FormField>
      <PasteInstructions client={client} keyCreated {...server} />
    </div>
  );
}
