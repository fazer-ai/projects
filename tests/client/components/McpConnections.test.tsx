/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import en from "@/client/locales/en.json";
import ptBR from "@/client/locales/pt-BR.json";
import { installFakeApi } from "@/tests/client/utils/fakeApi";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#190. The person's connected apps (Settings, Agents) and the admin's MCP
// clients (Admin): what they list and what their buttons write.

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (key: string, fallback?: string, values?: Record<string, string>) =>
      (fallback ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name: string) =>
        String(values?.[name] ?? ""),
      ),
    i18n: { language: "en" },
  }),
});

const { ToastProvider } = await import("@/client/components/Toast");

const { McpConnectionsCard } = await import(
  "@/client/components/agents/McpConnectionsCard"
);
const { AdminMcpClients } = await import(
  "@/client/components/admin/AdminMcpClients"
);

function renderIn(node: React.ReactNode) {
  return render(
    <TooltipPrimitive.Provider>
      <ToastProvider>{node}</ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

let restoreApi: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restoreApi?.();
  restoreApi = null;
});

const CONNECTION = {
  clientId: "c1",
  clientName: "Claude Code",
  unverified: true,
  agent: { id: "6", handle: "ana-ops", name: "Ops" },
  scopes: ["read", "write"],
  activeTokenCount: 1,
  lastApprovedAt: "2026-10-07T12:00:00.000Z",
};

describe("McpConnectionsCard", () => {
  test("lists each app with the agent it acts as, and disconnects that agent+client pair after confirming", async () => {
    let connections = [CONNECTION];
    const api = installFakeApi({
      "GET /api/mcp/me/connections": () => ({ connections }),
      "DELETE /api/mcp/me/connections/:agentId/:clientId": () => {
        connections = [];
        return { removedApproval: true, accessTokens: 1, refreshTokens: 1 };
      },
    });
    restoreApi = api.restore;
    renderIn(<McpConnectionsCard />);

    expect(await screen.findByText("Claude Code")).toBeDefined();
    expect(screen.getByText("as @ana-ops")).toBeDefined();
    expect(screen.getByText("Unverified")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));

    await waitFor(() =>
      expect(screen.getByText(en.mcp.connections.emptyHint)).toBeDefined(),
    );
    expect(api.writes().map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE /api/mcp/me/connections/6/c1",
    ]);
  });

  test("a failed load shows the error with a retry, never an empty list", async () => {
    const api = installFakeApi({});
    restoreApi = api.restore;
    renderIn(<McpConnectionsCard />);
    expect(await screen.findByRole("button", { name: /retry/i })).toBeDefined();
    expect(screen.queryByText(en.mcp.connections.emptyHint)).toBeNull();
  });

  // NOTE: fazer-ai/projects#1056. The empty list sends the person to the card above it by its name, which
  // lives in another key: renaming that card alone would leave the list pointing at nothing.
  test("with no app connected, the list names the card that connects one, in both languages", async () => {
    const api = installFakeApi({
      "GET /api/mcp/me/connections": () => ({ connections: [] }),
    });
    restoreApi = api.restore;
    renderIn(<McpConnectionsCard />);
    const line = await screen.findByText(en.mcp.connections.emptyHint);
    expect(line.className).toContain("text-text-muted");
    expect(line.parentElement?.className).not.toContain("p-0");
    for (const catalog of [en, ptBR])
      expect(catalog.mcp.connections.emptyHint).toContain(
        `“${catalog.mcp.connect.title}”`,
      );
  });
});

describe("AdminMcpClients", () => {
  const CLIENT = {
    clientId: "c1",
    name: "Claude Code",
    redirectUris: ["http://localhost:33418/callback"],
    firstParty: false,
    dynamicallyRegistered: true,
    unverified: true,
    createdAt: "2026-10-07T12:00:00.000Z",
  };
  const TOKEN = {
    id: "77",
    clientId: "c1",
    clientName: "Claude Code",
    agentId: "6",
    agentHandle: "ana-ops",
    ownerHandle: "ana",
    ownerEmail: "ana@example.com",
    scopes: ["read"],
    createdAt: "2026-10-07T12:00:00.000Z",
    expiresAt: "2026-10-07T12:15:00.000Z",
  };

  test("lists clients with their live tokens, trusts a client and revokes a pair", async () => {
    let client = CLIENT;
    let tokens = [TOKEN];
    const api = installFakeApi({
      // NOTE: fazer-ai/projects#985. A page of clients, and the live tokens of its clients.
      "GET /api/mcp/admin/clients": () => ({
        clients: [client],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
      "GET /api/mcp/admin/tokens": () => ({
        tokens,
        total: tokens.length,
        page: 1,
        pageSize: 100,
        totalPages: 1,
      }),
      "PATCH /api/mcp/admin/clients/:clientId": (call) => {
        client = { ...client, ...(call.body as object), unverified: false };
        return { client };
      },
      "DELETE /api/mcp/admin/tokens/:id": () => {
        tokens = [];
        return { accessTokens: 1, refreshTokens: 1 };
      },
    });
    restoreApi = api.restore;
    renderIn(<AdminMcpClients />);

    expect(await screen.findByText("Claude Code")).toBeDefined();
    expect(screen.getByText("localhost:33418")).toBeDefined();
    expect(screen.getByText(/@ana-ops of ana@example.com/)).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Trust" }));
    expect(await screen.findByText("Trusted")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() =>
      expect(screen.queryByText(/@ana-ops of ana@example.com/)).toBeNull(),
    );
    expect(api.writes().map((c) => [c.method, c.path, c.body])).toEqual([
      ["PATCH", "/api/mcp/admin/clients/c1", { firstParty: true }],
      ["DELETE", "/api/mcp/admin/tokens/77", undefined],
    ]);
  });
});
