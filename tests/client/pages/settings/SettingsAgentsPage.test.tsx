/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { treaty } from "@elysiajs/eden";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import type { App } from "@/app";
import { stubModule } from "@/tests/utils/stub-module";

const mockWriteText = mock(async (_: string) => {});
Object.defineProperty(navigator, "clipboard", {
  value: { writeText: mockWriteText },
  writable: true,
  configurable: true,
});

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "en" },
  }),
});

// NOTE: mutable so a test can make the person an admin of the organization (the `admin` scope is
// offered only then, by the role there, fazer-ai/projects#646) or
// point `publicUrl` at the server's address (the MCP command's origin, see `resolveMcpOrigin`).
let mockRole: "member" | "admin" = "member";
let mockPublicUrl = "";
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({
    user: { id: "1", email: "ana@example.com", name: "Ana", role: "USER" },
    organizationRole: mockRole,
    publicUrl: mockPublicUrl,
  }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

type Result = {
  data: unknown;
  error: { status: number; value: { error: string } } | null;
};

const mockAgentsGet = mock(
  async (): Promise<{ data: { data: unknown[] }; error: null }> => ({
    data: { data: [] },
    error: null,
  }),
);
const mockAgentsPost = mock(
  async (
    _body: unknown,
    _options: { headers: Record<string, string> },
  ): Promise<Result> => ({
    data: null,
    error: { status: 500, value: { error: "unset" } },
  }),
);
const mockAgentKeysGet = mock(
  async (): Promise<{ data: { data: unknown[] }; error: null }> => ({
    data: { data: [] },
    error: null,
  }),
);
const mockAgentKeyCreate = mock(
  async (
    _body: unknown,
    _options: { headers: Record<string, string> },
  ): Promise<Result> => ({
    data: null,
    error: { status: 500, value: { error: "unset" } },
  }),
);
const mockAgentPatch = mock(
  async (_body: unknown): Promise<{ error: Result["error"] }> => ({
    error: null,
  }),
);
const mockKeyRevoke = mock(
  async (): Promise<{ error: Result["error"] }> => ({ error: null }),
);

// NOTE: `agents({ id })` is used both as an object (`.patch`, `["api-keys"].get/.post`) and, on
// `["api-keys"]`, as a further-callable function (`({ keyId }).delete`).
const mockAgentsById = mock((_params: { id: string }) => ({
  patch: mockAgentPatch,
  "api-keys": Object.assign(
    (_p: { keyId: string }) => ({ delete: mockKeyRevoke }),
    { get: mockAgentKeysGet, post: mockAgentKeyCreate },
  ),
}));
const agentsEndpoint = Object.assign(mockAgentsById, {
  get: mockAgentsGet,
  post: mockAgentsPost,
});

const mockConnectionsGet = mock(async () => ({
  data: { connections: [] as unknown[] },
  error: null,
}));
const mcpEndpoint = {
  me: {
    connections: Object.assign(
      (_p: { agentId: string }) => (_q: { clientId: string }) => ({
        delete: async () => ({ error: null }),
      }),
      { get: mockConnectionsGet },
    ),
  },
};

// NOTE: overrides ONLY `v1.agents`, not the whole client: a real `treaty()` wrapped in Proxies
// keeps every other path the page calls delegating to the genuine client.
await stubModule(
  "@/client/lib/api",
  (() => {
    const real = treaty<App>(window.location.origin, { parseDate: false });
    // NOTE: the resume command card (fazer-ai/projects#1033), with nothing saved.
    const meProxy = new Proxy(real.api.v1.me, {
      get(target, prop, receiver) {
        if (prop === "resume-command-templates") {
          return {
            get: async () => ({ data: { templates: {} }, error: null }),
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const v1Proxy = new Proxy(real.api.v1, {
      get(target, prop, receiver) {
        if (prop === "agents") return agentsEndpoint;
        if (prop === "me") return meProxy;
        return Reflect.get(target, prop, receiver);
      },
    });
    const apiProxy = new Proxy(real.api, {
      get(target, prop, receiver) {
        if (prop === "v1") return v1Proxy;
        // NOTE: the connected-apps card (fazer-ai/projects#190), empty unless a test fills it.
        if (prop === "mcp") return mcpEndpoint;
        return Reflect.get(target, prop, receiver);
      },
    });
    return {
      api: new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === "api") return apiProxy;
          return Reflect.get(target, prop, receiver);
        },
      }),
    };
  })(),
);

const { ToastProvider } = await import("@/client/components/Toast");

const { SettingsAgentsPage } = await import(
  "@/client/pages/settings/SettingsAgentsPage"
);

function renderPage() {
  return render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <SettingsAgentsPage />
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

const agentRow = (overrides: Record<string, unknown> = {}) => ({
  id: "5",
  handle: "ana-agente",
  name: "Agente de Ana",
  kind: "AGENT",
  timezone: "America/Sao_Paulo",
  ownerId: "1",
  isDefault: true,
  deactivatedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  activeKeyCount: 0,
  lastUsedAt: null,
  ...overrides,
});

const DEFAULT_AGENT = agentRow();
const N8N_AGENT = agentRow({
  id: "6",
  handle: "n8n",
  name: "n8n",
  isDefault: false,
});

const KEY_ROW = {
  id: "9",
  prefix: "fzp_aaaaaaaa",
  name: "laptop",
  scopes: ["read"],
  createdAt: "2026-01-01T00:00:00.000Z",
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
};

const TOKEN = `fzp_${"b".repeat(43)}`;
const HOUR_MS = 60 * 60 * 1000;

function resetMocks(agents: unknown[] = [DEFAULT_AGENT]) {
  mockRole = "member";
  mockPublicUrl = "";
  mockAgentsGet.mockClear();
  mockAgentsGet.mockImplementation(async () => ({
    data: { data: agents },
    error: null,
  }));
  mockAgentsPost.mockClear();
  mockAgentsPost.mockImplementation(async () => ({
    data: null,
    error: { status: 500, value: { error: "unset" } },
  }));
  mockAgentKeysGet.mockClear();
  mockAgentKeysGet.mockImplementation(async () => ({
    data: { data: [] },
    error: null,
  }));
  mockAgentKeyCreate.mockClear();
  mockAgentKeyCreate.mockImplementation(async () => ({
    data: { id: "10", prefix: TOKEN.slice(0, 12), token: TOKEN },
    error: null,
  }));
  mockAgentPatch.mockClear();
  mockAgentPatch.mockImplementation(async () => ({ error: null }));
  mockKeyRevoke.mockClear();
  mockKeyRevoke.mockImplementation(async () => ({ error: null }));
  mockAgentsById.mockClear();
}

// NOTE: "New agent" names the card's button; the empty state has no second one, but this keeps the
// click unambiguous either way.
function clickNewAgent() {
  const [button] = screen.getAllByRole("button", { name: "New agent" });
  if (!button) throw new Error('no "New agent" button found');
  fireEvent.click(button);
}

async function openNewKeyFor(handleText: string) {
  const section = (await screen.findByRole("listitem", {
    name: handleText,
  })) as HTMLElement;
  fireEvent.click(within(section).getByRole("button", { name: /new key/i }));
  return screen.findByRole("dialog");
}

describe("SettingsAgentsPage: the person's own agents", () => {
  beforeEach(() => resetMocks([DEFAULT_AGENT, N8N_AGENT]));
  afterEach(() => cleanup());

  test("lists every agent in the order the API gives (default first), marks the default one and loads each agent's keys", async () => {
    mockAgentKeysGet.mockImplementation(async () => ({
      data: { data: [KEY_ROW] },
      error: null,
    }));
    renderPage();

    // NOTE: the agents are the items labelled by their name, not every list item on the page.
    const agentItems = () =>
      screen
        .getAllByRole("listitem")
        .filter((item) => item.hasAttribute("aria-labelledby"));
    await waitFor(() => expect(agentItems()).toHaveLength(2));
    const items = agentItems();
    expect(items.map((item) => item.getAttribute("aria-labelledby"))).toEqual([
      "agent-5-name",
      "agent-6-name",
    ]);
    const [first, second] = items as [HTMLElement, HTMLElement];
    expect(within(first).getByText("Agente de Ana")).toBeInTheDocument();
    expect(within(first).getByText("@ana-agente")).toBeInTheDocument();
    expect(within(first).getByText("Default")).toBeInTheDocument();
    expect(within(second).queryByText("Default")).toBeNull();
    await waitFor(() =>
      expect(within(first).getByText("laptop")).toBeInTheDocument(),
    );
    expect(mockAgentsById.mock.calls.map((c) => c[0].id)).toEqual(
      expect.arrayContaining(["5", "6"]),
    );
  });

  // NOTE: fazer-ai/projects#1659. An agent with no key is its row and New key.
  test("an agent with no key shows only its row, with New key", async () => {
    mockAgentKeysGet.mockImplementation(async () => ({
      data: { data: [] },
      error: null,
    }));
    renderPage();
    const row = await screen.findByRole("listitem", { name: "Agente de Ana" });
    await waitFor(() => expect(within(row).queryByRole("status")).toBeNull());
    expect(
      within(row).getByRole("button", { name: "New key" }),
    ).toBeInTheDocument();
    expect(within(row).queryByRole("table")).toBeNull();
    expect(within(row).queryByText(/Reactivate this agent/)).toBeNull();
  });

  test("creating an agent posts the handle, name and timezone with an Idempotency-Key and reloads the list", async () => {
    mockAgentsPost.mockImplementationOnce(async () => ({
      data: { id: "7", handle: "ops-bot" },
      error: null,
    }));
    renderPage();
    await waitFor(() => expect(mockAgentsGet).toHaveBeenCalledTimes(1));

    clickNewAgent();
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: /handle/i }), {
      target: { value: "Ops-Bot" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /^name$/i }), {
      target: { value: "Ops" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /create agent/i }));
    });

    await waitFor(() => expect(mockAgentsPost).toHaveBeenCalledTimes(1));
    const [body, options] = mockAgentsPost.mock.calls[0] as [
      Record<string, unknown>,
      { headers: Record<string, string> },
    ];
    expect(body).toEqual({
      handle: "ops-bot",
      name: "Ops",
      timezone: "America/Sao_Paulo",
    });
    expect(options.headers["idempotency-key"]).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(mockAgentsGet).toHaveBeenCalledTimes(2));
  });

  test("a key is created for THAT agent and its token is shown exactly once, with the MCP command", async () => {
    mockPublicUrl = "https://projects.example.com";
    renderPage();
    const dialog = await openNewKeyFor("n8n");

    fireEvent.change(within(dialog).getByRole("textbox", { name: /name/i }), {
      target: { value: "webhook" },
    });
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: /create key/i }),
      );
    });

    expect(await screen.findByText(TOKEN)).toBeInTheDocument();
    expect(mockAgentsById.mock.calls.map((c) => c[0].id)).toContain("6");
    const [body] = mockAgentKeyCreate.mock.calls[0] as [
      Record<string, unknown>,
      { headers: Record<string, string> },
    ];
    expect(body).toEqual({ name: "webhook", scopes: ["read", "write"] });
    // NOTE: fazer-ai/projects#181. The token appears once, in its own field, and neither the modal's
    // message nor the one of the page's card behind it carries it.
    expect((document.body.textContent ?? "").split(TOKEN)).toHaveLength(2);
    const copied: string[] = [];
    for (const button of screen.getAllByRole("button", {
      name: "Copy instructions",
      hidden: true,
    })) {
      mockWriteText.mockClear();
      await act(async () => {
        fireEvent.click(button);
      });
      const [value] = mockWriteText.mock.lastCall as [string];
      expect(value).not.toContain(TOKEN);
      copied.push(value);
    }
    const command = `claude mcp add --transport http -s user projects https://projects.example.com/api/mcp --header 'Authorization: Bearer \${PROJECTS_TOKEN}'`;
    expect(copied).toHaveLength(2);
    expect(copied.filter((value) => value.includes(command))).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: /done/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // NOTE: closed is gone: nothing on the page still carries the token.
    await waitFor(() =>
      expect(document.body.textContent ?? "").not.toContain(TOKEN),
    );
  });

  test("a person who is not an admin is never offered the admin scope", async () => {
    renderPage();
    const dialog = await openNewKeyFor("Agente de Ana");

    const switches = within(dialog).getAllByRole("switch");
    expect(switches).toHaveLength(2);
    expect(within(dialog).queryByText(/^admin:/)).toBeNull();
  });

  test("an admin key defaults to 24 hours, offers at most 7 days and never 'no expiration', and is sent with that expiry", async () => {
    mockRole = "admin";
    renderPage();
    const dialog = await openNewKeyFor("Agente de Ana");

    const select = within(dialog).getByRole("combobox") as HTMLSelectElement;
    const optionTexts = () =>
      Array.from(select.options).map((option) => option.textContent);
    // NOTE: an ordinary key may have no expiry.
    expect(optionTexts()).toContain("No expiration");

    const adminSwitch = within(dialog).getByRole("switch", {
      name: /^admin:/,
    });
    fireEvent.click(adminSwitch);

    expect(optionTexts()).toEqual(["24 hours", "3 days", "7 days"]);
    expect(select.value).toBe("24");
    expect(
      within(dialog).getByText(/admin key acts with your administrator/i),
    ).toBeInTheDocument();

    fireEvent.change(within(dialog).getByRole("textbox", { name: /name/i }), {
      target: { value: "audit" },
    });
    const before = Date.now();
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: /create key/i }),
      );
    });
    await screen.findByText(TOKEN);

    const [body] = mockAgentKeyCreate.mock.calls[0] as [
      { name: string; scopes: string[]; expiresAt: string },
      unknown,
    ];
    expect(body.scopes).toEqual(["read", "write", "admin"]);
    const ttl = new Date(body.expiresAt).getTime() - before;
    expect(ttl).toBeGreaterThan(24 * HOUR_MS - 60_000);
    expect(ttl).toBeLessThanOrEqual(24 * HOUR_MS + 60_000);
  });

  test("turning admin off goes back to the ordinary expiry choices", async () => {
    mockRole = "admin";
    renderPage();
    const dialog = await openNewKeyFor("Agente de Ana");
    const select = within(dialog).getByRole("combobox") as HTMLSelectElement;
    const adminSwitch = within(dialog).getByRole("switch", {
      name: /^admin:/,
    });

    fireEvent.click(adminSwitch);
    fireEvent.change(select, { target: { value: "168" } });
    expect(select.value).toBe("168");
    fireEvent.click(adminSwitch);

    expect(select.value).toBe("never");
    expect(Array.from(select.options).map((o) => o.textContent)).toContain(
      "No expiration",
    );
  });

  test("revoking a key calls DELETE on that agent's key and reloads", async () => {
    mockAgentKeysGet.mockImplementation(async () => ({
      data: { data: [KEY_ROW] },
      error: null,
    }));
    mockAgentsGet.mockImplementation(async () => ({
      data: { data: [DEFAULT_AGENT] },
      error: null,
    }));
    renderPage();
    await screen.findByText("laptop");

    fireEvent.click(screen.getByRole("button", { name: /^revoke/i }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /revoke/i }));
    });

    await waitFor(() => expect(mockKeyRevoke).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Key revoked")).toBeInTheDocument();
  });

  test("deactivating an agent sends deactivated: true for that agent", async () => {
    renderPage();
    const section = (await screen.findByRole("listitem", {
      name: "n8n",
    })) as HTMLElement;
    fireEvent.click(
      within(section).getByRole("button", { name: "Deactivate" }),
    );
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: /deactivate/i }),
      );
    });

    await waitFor(() => expect(mockAgentPatch).toHaveBeenCalledTimes(1));
    expect(mockAgentPatch.mock.calls[0]?.[0]).toEqual({ deactivated: true });
    expect(mockAgentsById.mock.calls.map((c) => c[0].id)).toContain("6");
    expect(await screen.findByText("Agent deactivated")).toBeInTheDocument();
  });

  test("a deactivated agent is marked and offers Reactivate", async () => {
    mockAgentsGet.mockImplementation(async () => ({
      data: {
        data: [agentRow({ deactivatedAt: "2026-09-01T00:00:00.000Z" })],
      },
      error: null,
    }));
    renderPage();
    const section = (await screen.findByRole("listitem", {
      name: "Agente de Ana",
    })) as HTMLElement;
    expect(within(section).getByText("Deactivated")).toBeInTheDocument();
    expect(
      within(section).getByRole("button", { name: "Reactivate" }),
    ).toBeInTheDocument();
    // NOTE: the API refuses a deactivated agent's keys, which no button in view says.
    const line = await within(section).findByText(
      /^Reactivate this agent before creating a key/,
    );
    expect(line.parentElement).toBe(section);
  });

  // NOTE: fazer-ai/projects#1663. A key made now would be refused until the agent is active again.
  for (const [label, keys] of [
    ["with no key", []],
    ["with a key", [KEY_ROW]],
  ] as const) {
    test(`a deactivated agent ${label} has New key off, and says why`, async () => {
      mockAgentsGet.mockImplementation(async () => ({
        data: {
          data: [agentRow({ deactivatedAt: "2026-09-01T00:00:00.000Z" })],
        },
        error: null,
      }));
      mockAgentKeysGet.mockImplementation(async () => ({
        data: { data: [...keys] },
        error: null,
      }));
      renderPage();
      const section = await screen.findByRole("listitem", {
        name: "Agente de Ana",
      });
      if (keys.length > 0) await within(section).findByText("laptop");
      const button = within(section).getByRole("button", { name: "New key" });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(
        /^Reactivate this agent before creating a key/,
      );
    });
  }

  test("an active agent has New key on, with nothing about reactivating", async () => {
    renderPage();
    const section = await screen.findByRole("listitem", {
      name: "Agente de Ana",
    });
    const button = within(section).getByRole("button", { name: "New key" });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute("aria-describedby");
    expect(within(section).queryByText(/^Reactivate this agent/)).toBeNull();
  });
});

// NOTE: ported from the old admin screen's CreateAgentModal tests: the modal moved here unchanged
// in behavior, so every regression it guarded still applies.
// NOTE: fazer-ai/projects#821. Connecting comes right after the agents it connects, then how to
// reopen their sessions, then the apps connected.
describe("SettingsAgentsPage: the order of the sections", () => {
  beforeEach(() => resetMocks());
  afterEach(() => cleanup());

  test("agents, connect, reopening sessions, connected apps", async () => {
    renderPage();
    await screen.findByText("Agente de Ana");
    await screen.findByText("Reopening agent sessions");
    const headings = screen
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent?.trim());
    expect(headings).toEqual([
      "Agents",
      "Connect an agent",
      "Reopening agent sessions",
      "Connected apps",
    ]);
  });
});

describe("SettingsAgentsPage: CreateAgentModal keeps the attempt on an in-flight 409", () => {
  beforeEach(() => resetMocks([]));
  afterEach(() => cleanup());

  test("an in-flight 409 keeps the key: the retry reuses it and recovers the created agent", async () => {
    mockAgentsPost.mockImplementationOnce(async () => ({
      data: null,
      error: {
        status: 409,
        value: {
          error: "A request with this Idempotency-Key is still in progress",
        },
      },
    }));
    mockAgentsPost.mockImplementationOnce(async () => ({
      data: { id: "7", handle: "ops-bot" },
      error: null,
    }));

    renderPage();
    await waitFor(() => expect(mockAgentsGet).toHaveBeenCalled());
    clickNewAgent();
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: /handle/i }), {
      target: { value: "ops-bot" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /^name$/i }), {
      target: { value: "Ops" },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /create agent/i }));
    });
    await screen.findByText(/still in progress/i);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /create agent/i }));
    });
    await waitFor(() => expect(mockAgentsPost).toHaveBeenCalledTimes(2));

    const calls = mockAgentsPost.mock.calls as Array<
      [unknown, { headers: Record<string, string> }]
    >;
    const firstKey = calls[0]?.[1].headers["idempotency-key"];
    expect(firstKey).toBeTruthy();
    expect(calls[1]?.[1].headers["idempotency-key"]).toBe(firstKey);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("a 422 (invalid handle) still discards the key: the next attempt is a fresh one", async () => {
    mockAgentsPost.mockImplementationOnce(async () => ({
      data: null,
      error: { status: 422, value: { error: "Invalid handle" } },
    }));
    mockAgentsPost.mockImplementationOnce(async () => ({
      data: { id: "7", handle: "ops-bot" },
      error: null,
    }));

    renderPage();
    await waitFor(() => expect(mockAgentsGet).toHaveBeenCalled());
    clickNewAgent();
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: /handle/i }), {
      target: { value: "ops-bot" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /^name$/i }), {
      target: { value: "Ops" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /create agent/i }));
    });
    await screen.findByText("Invalid handle");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /create agent/i }));
    });
    await waitFor(() => expect(mockAgentsPost).toHaveBeenCalledTimes(2));

    const calls = mockAgentsPost.mock.calls as Array<
      [unknown, { headers: Record<string, string> }]
    >;
    expect(calls[1]?.[1].headers["idempotency-key"]).not.toBe(
      calls[0]?.[1].headers["idempotency-key"],
    );
  });

  // NOTE: a native `maxLength={32}` would silently drop the 33rd keystroke; asserting the DOM
  // property is what tells fixed from broken, since `fireEvent.change` never respects it.
  test("a 33-character handle is kept in full, shown as invalid, and blocks Create instead of being silently truncated", async () => {
    renderPage();
    await waitFor(() => expect(mockAgentsGet).toHaveBeenCalled());
    clickNewAgent();
    await screen.findByRole("dialog");
    const handleInput = screen.getByRole("textbox", {
      name: /handle/i,
    }) as HTMLInputElement;
    expect(handleInput.maxLength).toBe(-1);

    const tooLong = "a".repeat(33);
    fireEvent.change(handleInput, { target: { value: tooLong } });
    fireEvent.change(screen.getByRole("textbox", { name: /^name$/i }), {
      target: { value: "Ops" },
    });

    expect(handleInput).toHaveValue(tooLong);
    expect(handleInput).toHaveAttribute("aria-invalid", "true");
    const message = screen.getByText(/32 characters/i);
    expect(handleInput.getAttribute("aria-describedby")).toContain(message.id);
    expect(
      screen.getByRole("button", { name: /create agent/i }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /create agent/i }));
    expect(mockAgentsPost).not.toHaveBeenCalled();
  });

  test("creating an agent still works outside a secure context (no crypto.randomUUID)", async () => {
    const original = crypto.randomUUID;
    // @ts-expect-error simulating a non-secure context, where the method does not exist at all
    crypto.randomUUID = undefined;
    try {
      renderPage();
      await waitFor(() => expect(mockAgentsGet).toHaveBeenCalled());
      clickNewAgent();
      await screen.findByRole("dialog");
      fireEvent.change(screen.getByRole("textbox", { name: /handle/i }), {
        target: { value: "ops-bot" },
      });
      fireEvent.change(screen.getByRole("textbox", { name: /^name$/i }), {
        target: { value: "Ops" },
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /create agent/i }));
      });
      await waitFor(() => expect(mockAgentsPost).toHaveBeenCalledTimes(1));
    } finally {
      crypto.randomUUID = original;
    }
  });

  // NOTE: `unsavedChanges` must not be ANDed with `!submitting`, or the Back-button trap drops
  // while the request runs (see docs/unsaved-changes.md). This leaves a dirty modal mounted on
  // purpose; tests/setup.ts waits the guard out after every test.
  test("the Back-button trap stays registered while agent creation is in flight", async () => {
    let resolvePost: ((value: Result) => void) | null = null;
    mockAgentsPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePost = resolve;
        }),
    );
    window.history.replaceState(null, "");

    renderPage();
    await waitFor(() => expect(mockAgentsGet).toHaveBeenCalled());
    clickNewAgent();
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: /handle/i }), {
      target: { value: "ops-bot" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /^name$/i }), {
      target: { value: "Ops" },
    });
    fireEvent.click(screen.getByRole("button", { name: /create agent/i }));
    await waitFor(() => expect(mockAgentsPost).toHaveBeenCalledTimes(1));

    expect(window.history.state?.__unsavedBackGuard).toBe(true);

    await act(async () => {
      resolvePost?.({
        data: null,
        error: { status: 500, value: { error: "boom" } },
      });
      await Promise.resolve();
    });
  });

  test("a rejected agent creation shows the fallback error and keeps the form", async () => {
    mockAgentsPost.mockImplementation(() =>
      Promise.reject(new Error("network")),
    );
    renderPage();
    await waitFor(() => expect(mockAgentsGet).toHaveBeenCalled());
    clickNewAgent();
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: /handle/i }), {
      target: { value: "ops-bot" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /^name$/i }), {
      target: { value: "Ops" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /create agent/i }));
    });

    expect(
      await screen.findByText("Could not create the agent."),
    ).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /create agent/i }),
    ).not.toBeDisabled();
  });
});

// NOTE: the connect card's commands read the server's PUBLIC_URL, never the
// browser's own origin (a reverse proxy or a LAN IP would paste a host that does not work later).
describe("SettingsAgentsPage: the MCP command uses PUBLIC_URL, not the browser's origin", () => {
  const BROWSER_ORIGIN = "http://localhost:5173";
  const SERVER_PUBLIC_URL = "https://app.example.com";

  beforeEach(() => {
    resetMocks();
    // @ts-expect-error happy-dom-only global, not in the DOM lib types
    window.happyDOM?.setURL?.(`${BROWSER_ORIGIN}/settings/agents`);
    mockPublicUrl = SERVER_PUBLIC_URL;
  });

  afterEach(() => {
    mockPublicUrl = "";
    cleanup();
    // NOTE: the window is shared with every later file; hand happy-dom's default URL back
    // (fazer-ai/projects#120, the same leak LoginPage.test.tsx had).
    // @ts-expect-error happy-dom-only global, not in the DOM lib types
    window.happyDOM?.setURL?.("about:blank");
  });

  test("shows the server's origin and never the browser's own", async () => {
    renderPage();
    await waitFor(() => expect(mockAgentsGet).toHaveBeenCalled());
    expect(
      await screen.findByText(`${SERVER_PUBLIC_URL}/api/mcp`),
    ).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toContain(BROWSER_ORIGIN);
  });

  test("falls back to the browser's origin only while PUBLIC_URL has not arrived yet", async () => {
    mockPublicUrl = "";
    renderPage();
    await waitFor(() => expect(mockAgentsGet).toHaveBeenCalled());
    expect(
      await screen.findByText(`${BROWSER_ORIGIN}/api/mcp`),
    ).toBeInTheDocument();
  });
});

// NOTE: Eden REJECTS instead of resolving `{ error }` for a request that never reached the server;
// without a catch the screen would read as an empty list, and a failed mutation would go silent
// (ConfirmDialog swallows the rethrow by design).
describe("SettingsAgentsPage: rejected requests surface, never a silent empty list", () => {
  beforeEach(() => resetMocks());
  afterEach(() => cleanup());

  test("a rejected agents load shows the error state with Retry", async () => {
    mockAgentsGet.mockImplementation(() =>
      Promise.reject(new Error("network")),
    );
    renderPage();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  test("a rejected per-agent keys load shows the error state with Retry", async () => {
    mockAgentKeysGet.mockImplementation(() =>
      Promise.reject(new Error("network")),
    );
    renderPage();
    await waitFor(() => expect(mockAgentKeysGet).toHaveBeenCalled());
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  test("a rejected deactivate shows the fallback toast and keeps the dialog open", async () => {
    mockAgentPatch.mockImplementation(() =>
      Promise.reject(new Error("network")),
    );
    renderPage();
    await screen.findByText("Agente de Ana");
    fireEvent.click(screen.getByRole("button", { name: "Deactivate" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: /deactivate/i }),
    );
    expect(
      await screen.findByText("Could not update the agent."),
    ).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("a rejected revoke shows the fallback toast and keeps the dialog open", async () => {
    mockAgentKeysGet.mockImplementation(async () => ({
      data: { data: [KEY_ROW] },
      error: null,
    }));
    mockKeyRevoke.mockImplementation(() =>
      Promise.reject(new Error("network")),
    );
    renderPage();
    await screen.findByText("laptop");
    fireEvent.click(screen.getByRole("button", { name: /^revoke/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /revoke/i }));
    expect(
      await screen.findByText("Could not revoke the key."),
    ).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
