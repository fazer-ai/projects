import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import config from "@/config";
import {
  describeIntegration,
  prisma,
  waitFor,
} from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { restoreClock, setClock } from "./helpers/clock";
import {
  callTool,
  mcpRequest,
  rpc,
  type ToolResult,
  toolData,
  toolError,
} from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  json,
  sessionCookieFor,
  setRole,
  withBearer,
  withCookie,
} from "./helpers/principals";

const app = (await import("@/app")).default;

// NOTE: The realm plus the RFC 9728 pointer that sends an OAuth client to sign in
// (fazer-ai/projects#190).
const CHALLENGE = `Bearer realm="projects", resource_metadata="${config.publicUrl.replace(/\/$/, "")}/.well-known/oauth-protected-resource/api/mcp"`;
// NOTE: The surface issue #10 fixes, in its order.
const REGISTERED_TOOLS = [
  "whoami",
  "people_search",
  // NOTE: fazer-ai/projects#649.
  "organization_get",
  "organization_members_list",
  "organization_agent_instructions_get",
  // NOTE: fazer-ai/projects#885. Its schedule and cancel are `admin`, listed only to an admin key.
  "organization_deletion_get",
  "profile_update",
  "owner_profile_update",
  // NOTE: fazer-ai/projects#942.
  "account_deletion_get",
  "account_deletion_cancel",
  "projects_tree",
  "project_get",
  "project_audience",
  "project_create",
  "project_update",
  "project_move",
  "project_archive",
  "project_unarchive",
  "project_merge",
  "project_delete",
  "tasks_search",
  "task_get",
  "task_activity",
  "task_create",
  "task_update",
  "task_checklist_toggle",
  "task_complete",
  "task_reopen",
  "task_move",
  "task_merge",
  "task_unmerge",
  "task_delete",
  "tasks_trash",
  "task_restore",
  "task_purge",
  "task_comment",
  "task_comments",
  "project_comment",
  "project_comments",
  "comment_replies",
  "comment_update",
  "comment_checklist_toggle",
  "comment_delete",
  "comment_react",
  "task_link",
  "task_unlink",
  "task_subscribers",
  "task_subscribe",
  "project_subscribers",
  "project_subscribe",
  "attachment_limits",
  "task_attachments_list",
  "attachment_upload_begin",
  "attachment_upload_complete",
  "attachment_upload",
  "attachment_url",
  "attachment_delete",
  "attachment_restore",
  "task_recurrence_set",
  "task_recurrence_remove",
  "task_recurrence_preview",
  "task_completions",
  "task_reminder_add",
  "task_reminders_list",
  "task_reminder_remove",
  "task_reminder_update",
  "agent_session_touch",
  "agent_session_context",
  "agent_session_news",
  "agent_session_link",
  "task_agent_sessions",
  "agent_session_remove",
  "agent_setup",
  "task_review_request",
  "task_review_approve",
  "task_review_request_changes",
  "task_review_cancel",
  "task_review_nudge",
  "views_mine",
  "views_today",
  "views_upcoming",
  "views_counts",
  "views_reviews",
  // NOTE: Saved views over MCP, which used to be REST only (route-coverage.ts).
  "saved_views_list",
  "saved_view_tasks",
  "saved_view_create",
  "saved_view_update",
  "saved_view_delete",
  "webhooks_list",
  "webhook_create",
  "webhook_update",
  "webhook_secret_replace",
  "webhook_delete",
  "webhook_test",
  "webhook_deliveries",
  "webhook_redeliver",
  // NOTE: fazer-ai/projects#248: a person's page.
  "person_tasks",
  "people_today",
  "labels_list",
  "label_create",
  "label_update",
  "label_delete",
  // NOTE: workflows, the statuses of a project.
  "workflows_list",
  "workflow_create",
  "workflow_update",
  "project_set_workflow",
  "workflow_delete",
  "notifications_list",
  "notifications_read",
  "notifications_unread",
  "notifications_archive",
  "notification_preferences_get",
  "notification_preferences_update",
  "organization_usage",
  "export_start",
  "exports_list",
  "export_get",
  "import_get",
  "import_list",
  "import_start",
  "import_upload_begin",
  "import_upload_complete",
  "import_mapping_set",
  "import_apply",
  "import_undo_preview",
  "import_undo",
  "changes_since",
];
// NOTE: the admin-only tool (fazer-ai/projects#80), listed only for a key that holds `admin`.
const ADMIN_TOOLS = ["admin_agents_list"];
// NOTE: the `admin` tools that sit inside the list, in its order, after the tool named.
const INNER_ADMIN_TOOLS: Record<string, string[]> = {
  organization_agent_instructions_get: ["organization_agent_instructions_set"],
  organization_deletion_get: ["organization_deletion_cancel"],
  // NOTE: fazer-ai/projects#979: asking the members to export their Pessoal.
  export_get: ["personal_export_request_get", "personal_export_request_send"],
};
const ADMIN_LISTED = [
  ...REGISTERED_TOOLS.flatMap((name) => [
    name,
    ...(INNER_ADMIN_TOOLS[name] ?? []),
  ]),
  ...ADMIN_TOOLS,
];
// NOTE: fazer-ai/projects#887. Listed for an admin key the instance operator minted for them (`instanceOperator`).
const OPERATOR_TOOLS = [
  "operator_organizations_list",
  "operator_organization_suspend",
  "operator_organization_reactivate",
  "operator_pending_accounts_list",
  "operator_pending_account_verify",
  "operator_pending_account_reject",
  "operator_user_organization_limit_set",
];
const DAY_MS = 24 * 60 * 60 * 1000;

async function restJson<T = Record<string, unknown>>(
  path: string,
  headers: Record<string, string>,
): Promise<T> {
  const res = await api(path, { headers });
  if (res.status !== 200) {
    throw new Error(`${path}: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as T;
}

async function gabrielWithKey(
  scopes: string[] = ["read", "write"],
  timezone = "America/Sao_Paulo",
) {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
    role: "ADMIN",
    timezone,
  });
  const cookie = await sessionCookieFor(gabriel);
  // NOTE: an admin key always expires, 7 days at most (fazer-ai/projects#80).
  const key = await createKeyByCookie(cookie, {
    name: "claude",
    scopes,
    ...(scopes.includes("admin")
      ? { expiresAt: new Date(Date.now() + DAY_MS).toISOString() }
      : {}),
  });
  const agent = await defaultAgentOf(gabriel.id);
  // NOTE: the first Bearer call stamps `lastUsedAt` after the response, and a key list read on
  // either side of that write would differ in one field. Used once and waited out here, the key
  // stays unstamped for the next minute, which is longer than any test in this file.
  await api("/api/v1/me", { headers: withBearer(key.token) });
  await waitFor(
    async () =>
      (
        await prisma.apiKey.findUniqueOrThrow({
          where: { id: BigInt(key.id) },
        })
      ).lastUsedAt,
    "lastUsedAt of the test key",
  );
  return { gabriel, agent, cookie, key };
}

async function createAgent(cookie: string, handle: string) {
  const res = await json(
    "/api/v1/agents",
    "POST",
    { handle, name: handle },
    withCookie(cookie),
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; handle: string };
}

describeIntegration("the MCP transport through the real app", () => {
  afterEach(restoreClock);

  test("the confirmation refusal speaks the caller's language and calls no tool irreversible (#466)", async () => {
    const { key } = await gabrielWithKey();
    for (const [language, says, never] of [
      ["en", "runs only with confirm: true", /cannot be undone/],
      ["pt-BR", "só roda com confirm: true", /não pode ser desfeita/],
    ] as const) {
      const res = await mcpRequest(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "task_delete", arguments: { taskId: "1" } },
        },
        { Authorization: `Bearer ${key.token}`, "accept-language": language },
      );
      const body = (await res.json()) as { result: ToolResult };
      const error = JSON.parse(body.result.content[0]?.text ?? "{}") as {
        code: string;
        message: string;
      };
      expect(`${language}: ${error.code}`).toBe(
        `${language}: confirmation_required`,
      );
      expect(error.message).toContain(says);
      expect(error.message).not.toMatch(never);
    }
  });

  test("initialize, then tools/list returns every registered tool with an inputSchema; GET and DELETE are 405", async () => {
    const { key } = await gabrielWithKey();

    const init = await rpc(key.token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "integration-test", version: "0" },
    });
    expect(init.status).toBe(200);
    const initResult = init.body.result as {
      protocolVersion: string;
      capabilities: { tools?: unknown };
      serverInfo: { name: string };
      instructions?: string;
    };
    expect(initResult.protocolVersion).toBe("2025-06-18");
    expect(initResult.capabilities.tools).toBeDefined();
    expect(initResult.instructions).toContain("whoami");
    expect(initResult.instructions).toContain("confirmation_required");
    expect(initResult.instructions).not.toMatch(/irreversible/i);
    // NOTE: the instructions reach a client with no skill loaded, so they carry how to cite a task.
    expect(initResult.instructions).toContain(
      "cite a task of this organization as `#123`",
    );

    const listed = await rpc(key.token, "tools/list");
    expect(listed.status).toBe(200);
    const tools = (
      listed.body.result as {
        tools: Array<{
          name: string;
          description?: string;
          inputSchema: { type: string; properties?: Record<string, unknown> };
        }>;
      }
    ).tools;
    expect(tools.map((t) => t.name)).toEqual(REGISTERED_TOOLS);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.description).toBe("string");
    }
    // NOTE: every write carries the retry key, no read does.
    const create = tools.find((t) => t.name === "task_create");
    expect(create?.inputSchema.properties?.idempotencyKey).toBeDefined();
    const whoami = tools.find((t) => t.name === "whoami");
    expect(whoami?.inputSchema.properties?.idempotencyKey).toBeUndefined();

    for (const method of ["GET", "DELETE"]) {
      const res = await api("/api/mcp", {
        method,
        headers: withBearer(key.token),
      });
      expect(`${method} ${res.status}`).toBe(`${method} 405`);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  test("without a valid Bearer the transport answers 401 with the realm and the OAuth discovery pointer, and never falls back to the cookie", async () => {
    const { cookie } = await gabrielWithKey();
    const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };

    const cases: Array<[string, Record<string, string>]> = [
      ["no header", {}],
      ["cookie only", withCookie(cookie)],
      ["unknown key", withBearer(`fzp_${"A".repeat(43)}`)],
      ["malformed", withBearer("abc")],
      ["unknown OAuth token", withBearer(`fzpat_${"A".repeat(43)}`)],
      ["bad key and a good cookie", withBearer("abc", withCookie(cookie))],
    ];
    for (const [label, headers] of cases) {
      const res = await mcpRequest(body, headers);
      expect(`${label}: ${res.status}`).toBe(`${label}: 401`);
      expect(res.headers.get("www-authenticate")).toBe(CHALLENGE);
      expect(await res.json()).toEqual({ error: expect.any(String) });
    }
  });

  test("whoami is GET /me with via MCP, and today is the calendar date in the user's timezone", async () => {
    // NOTE: already the 16th in Kiritimati and still the 15th in UTC and São Paulo, so a `today`
    // computed in the wrong zone is caught whatever the hour of the run.
    setClock(new Date("2026-10-15T20:00:00.000Z"));
    const { gabriel, agent, key } = await gabrielWithKey(
      ["read"],
      "Pacific/Kiritimati",
    );

    const rest = await restJson("/api/v1/me", withBearer(key.token));
    const mcp = await toolData(key.token, "whoami");

    expect(rest.via).toBe("API_KEY");
    expect(mcp).toEqual({ ...rest, via: "MCP" });
    // NOTE: the key acts as the person's default agent, born with the person's timezone, and says
    // whose agent it is.
    expect(mcp).toMatchObject({
      user: {
        id: agent.id.toString(),
        handle: "gabriel-agente",
        kind: "AGENT",
        ownerId: gabriel.id.toString(),
        timezone: "Pacific/Kiritimati",
      },
      scopes: ["read"],
      today: "2026-10-16",
    });
  });

  test("people_search answers what GET /people answers, deactivated users included in neither", async () => {
    const { cookie, key } = await gabrielWithKey();
    await createHuman({ email: "ana@example.com", handle: "ana", name: "Ana" });
    await createAgent(cookie, "ops-bot");
    const gone = await createAgent(cookie, "old-bot");
    await prisma.user.update({
      where: { id: BigInt(gone.id) },
      data: { deactivatedAt: new Date() },
    });

    for (const [query, args] of [
      ["", {}],
      ["?q=bot", { q: "bot" }],
      ["?q=a&limit=1&offset=1", { q: "a", limit: 1, offset: 1 }],
    ] as const) {
      const rest = await restJson(
        `/api/v1/people${query}`,
        withBearer(key.token),
      );
      const mcp = await toolData(key.token, "people_search", args);
      expect(mcp).toEqual(rest);
    }
    const everyone = await toolData<{
      data: Array<{ handle: string; owner: { handle: string } | null }>;
    }>(key.token, "people_search");
    expect(
      everyone.data.map((p) => [p.handle, p.owner?.handle ?? null]),
    ).toEqual([
      ["ana", null],
      ["ana-agente", "ana"],
      ["gabriel", null],
      ["gabriel-agente", "gabriel"],
      ["ops-bot", "gabriel"],
    ]);
  });

  test("a key manages no keys: there is no key tool, and the REST key routes are 403, its own id included; the key stays live", async () => {
    const { key } = await gabrielWithKey(["read", "write", "admin"]);
    // NOTE: fazer-ai/projects#80, decision 6: keys, a leaked one too, are managed from the web app.
    const listed = (
      (await rpc(key.token, "tools/list")).body.result as {
        tools: Array<{ name: string }>;
      }
    ).tools.map((t) => t.name);
    expect(listed.filter((name) => name.startsWith("api_key_"))).toEqual([]);
    for (const name of ["api_key_list", "api_key_revoke"]) {
      const refused = await toolError(key.token, name, { keyId: key.id });
      expect(`${name}: ${refused.code}`).toBe(`${name}: unknown_tool`);
    }
    const attempts: Array<[string, Promise<Response>]> = [
      ["GET", api("/api/v1/me/api-keys", { headers: withBearer(key.token) })],
      [
        "POST",
        json(
          "/api/v1/me/api-keys",
          "POST",
          { name: "x", scopes: ["read"] },
          withBearer(key.token),
        ),
      ],
      [
        "DELETE own",
        api(`/api/v1/me/api-keys/${key.id}`, {
          method: "DELETE",
          headers: withBearer(key.token),
        }),
      ],
    ];
    for (const [label, pending] of attempts) {
      expect(`${label}: ${(await pending).status}`).toBe(`${label}: 403`);
    }
    expect(
      (
        await prisma.apiKey.findUniqueOrThrow({
          where: { id: BigInt(key.id) },
        })
      ).revokedAt,
    ).toBeNull();
    expect((await callTool(key.token, "whoami")).isError).toBeUndefined();
    expect(
      await prisma.activity.count({ where: { action: "api_key.revoked" } }),
    ).toBe(0);
  });

  test("changes_since answers what GET /changes answers, with since as a number or a string", async () => {
    const { cookie, key } = await gabrielWithKey();
    await createAgent(cookie, "ops-bot");
    await ageChanges();

    const rest = await restJson(
      "/api/v1/changes?since=0",
      withBearer(key.token),
    );
    const fromNumber = await toolData<{ nextCursor: string; data: unknown[] }>(
      key.token,
      "changes_since",
      { since: 0 },
    );
    expect(fromNumber).toEqual(rest as typeof fromNumber);
    expect(fromNumber.data.length).toBeGreaterThan(0);
    expect(fromNumber.nextCursor).toMatch(/^[0-9]+$/);

    const narrowed = await restJson(
      "/api/v1/changes?since=1&entityType=USER&limit=1",
      withBearer(key.token),
    );
    const fromString = await toolData(key.token, "changes_since", {
      since: "1",
      entityType: "USER",
      limit: 1,
    });
    expect(fromString).toEqual(narrowed);

    const pastCeiling = await toolError(key.token, "changes_since", {
      since: "9223372036854775808",
    });
    expect(pastCeiling.code).toBe("unprocessable");
  });

  test("admin_agents_list is listed and callable only with the admin scope, and is the REST oversight", async () => {
    const { gabriel, agent, cookie, key } = await gabrielWithKey([
      "read",
      "write",
      "admin",
    ]);
    const bot = await createAgent(cookie, "ops-bot");
    const _botKey = await createKeyByCookie(
      cookie,
      { name: "bot", scopes: ["read"] },
      bot.id,
    );

    const listedFor = async (token: string) =>
      (
        (await rpc(token, "tools/list")).body.result as {
          tools: Array<{ name: string }>;
        }
      ).tools.map((t) => t.name);
    // NOTE: Gabriel is the instance operator too, but this key was not minted for the operator's tools
    // (`instanceOperator`), so it lists none of them (fazer-ai/projects#887, Codex r2 on #895).
    expect(await listedFor(key.token)).toEqual(ADMIN_LISTED);
    const operatorKey = await createKeyByCookie(
      cookie,
      {
        name: "operador",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + DAY_MS).toISOString(),
        instanceOperator: true,
      },
      agent.id,
    );
    expect(await listedFor(operatorKey.token)).toEqual([
      ...ADMIN_LISTED,
      ...OPERATOR_TOOLS,
    ]);

    // NOTE: the oversight through MCP is the REST oversight (web session only) seen through the
    // same service: same agents, same owners, same keys.
    const oversight = await toolData<{
      data: Array<Record<string, unknown>>;
    }>(key.token, "admin_agents_list");
    const rest = await restJson<{
      data: Array<{
        id: string;
        handle: string;
        name: string;
        avatarUrl: string | null;
        isDefault: boolean;
        deactivatedAt: string | null;
        owner: { id: string; handle: string; name: string; role: string };
        apiKeys: unknown[];
      }>;
    }>("/api/v1/admin/agents", withCookie(cookie));
    expect(oversight.data).toEqual(
      rest.data.map((a) => ({
        id: a.id,
        handle: a.handle,
        name: a.name,
        avatarUrl: a.avatarUrl,
        isDefault: a.isDefault,
        deactivatedAt: a.deactivatedAt,
        owner: {
          id: a.owner.id,
          handle: a.owner.handle,
          name: a.owner.name,
          role: a.owner.role,
        },
        apiKeys: a.apiKeys,
      })),
    );
    expect(
      oversight.data.map((a) => [a.handle, (a.apiKeys as unknown[]).length]),
    ).toEqual([
      // NOTE: his admin key and the operator's key minted above.
      ["gabriel-agente", 2],
      ["ops-bot", 1],
    ]);
    expect(oversight.data[0]?.id).toBe(agent.id.toString());
    // NOTE: the REST oversight is the browser's alone, even for an admin key.
    const restByKey = await api("/api/v1/admin/agents", {
      headers: withBearer(key.token),
    });
    expect(restByKey.status).toBe(403);

    // NOTE: a key without `admin` neither sees the tool nor may call it.
    const plain = await createKeyByCookie(cookie, {
      name: "plain",
      scopes: ["read", "write"],
    });
    expect(await listedFor(plain.token)).toEqual(REGISTERED_TOOLS);
    expect((await toolError(plain.token, "admin_agents_list")).code).toBe(
      "forbidden",
    );

    // NOTE: demoting the owner takes the admin scope away on the very next call.
    await setRole(gabriel.id, "USER");
    expect(await listedFor(key.token)).toEqual(REGISTERED_TOOLS);
    expect((await toolError(key.token, "admin_agents_list")).code).toBe(
      "forbidden",
    );
  });

  test("a read-only key cannot run a write tool: forbidden, and nothing changes", async () => {
    const { cookie } = await gabrielWithKey();
    const ro = await createKeyByCookie(cookie, {
      name: "ro",
      scopes: ["read"],
    });
    const projectsBefore = await prisma.project.count();

    const refused = await toolError(ro.token, "project_create", {
      title: "não deveria existir",
    });
    expect(refused.code).toBe("forbidden");
    expect(await prisma.project.count()).toBe(projectsBefore);
    // NOTE: reads still work with the same key.
    expect((await callTool(ro.token, "whoami")).isError).toBeUndefined();
  });

  test("deactivating the owner makes the next MCP call a 401, and MCP traffic is on the per-key budget", async () => {
    const { gabriel, key } = await gabrielWithKey();

    const ok = await mcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      withBearer(key.token),
    );
    expect(ok.status).toBe(200);
    // NOTE: the header names the bucket that answered: the per-key one, shared with REST.
    expect(ok.headers.get("ratelimit-limit")).toBe(
      String(config.rateLimit.apiKeyPerMin),
    );

    await prisma.user.update({
      where: { id: gabriel.id },
      data: { deactivatedAt: new Date() },
    });
    const after = await mcpRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      withBearer(key.token),
    );
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toBe(CHALLENGE);
  });

  test("the SDK's own client connects, lists and calls a tool through the transport", async () => {
    const { key } = await gabrielWithKey(["read"]);
    const client = new Client({ name: "sdk-client", version: "0" });
    const transport = new StreamableHTTPClientTransport(
      new URL("http://localhost/api/mcp"),
      {
        requestInit: { headers: withBearer(key.token) },
        // NOTE: Straight into the app, no socket. The SDK builds its init with the globals it
        // finds, which under test are happy-dom's (an AbortSignal and a Headers that Bun's own
        // Request refuses), so the init is rebuilt from plain values.
        fetch: (url, init) =>
          app.handle(
            new BunRequest(String(url), {
              method: init?.method,
              body: init?.body as string | undefined,
              headers: Object.fromEntries(
                new Headers(init?.headers as HeadersInit).entries(),
              ),
            }),
          ),
      },
    );
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(REGISTERED_TOOLS);
      const result = await client.callTool({ name: "whoami", arguments: {} });
      expect(result.structuredContent).toMatchObject({
        via: "MCP",
        user: { handle: "gabriel-agente", kind: "AGENT" },
      });
    } finally {
      await client.close();
    }
  });
});
