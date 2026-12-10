import { beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { DefaultContext } from "elysia-rate-limit";
import { handleApiError } from "@/api/lib/error-handler";
import {
  mockAgent,
  mockApiKeyFindUnique,
  mockVerifiedKeyRow,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { mcpController } = await import("@/api/features/mcp/mcp.controller");
const { protectedResourceMetadataUrl } = await import(
  "@/api/features/mcp/oauth/metadata"
);
const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");
const { mcpMaxRequestBodySize } = await import("@/api/features/mcp/mcp.limits");
const config = (await import("@/config")).default;
const { authPlugin, BEARER_CHALLENGE, LEGACY_COOKIE_NAME } = await import(
  "@/api/lib/auth"
);
const { generateApiKeyToken, hashApiKeyToken } = await import(
  "@/api/features/core/api-keys/api-keys.service"
);
const { apiKeyRateLimitMiddleware } = await import(
  "@/api/middlewares/rateLimit"
);

// NOTE: Attachments as a configured deploy has them: the MCP body bound rises with the inline
// upload limit (`mcpMaxRequestBodySize`).
const ATTACHMENTS_ON: NonNullable<typeof config.attachments> = {
  endpoint: "http://127.0.0.1:1",
  bucket: "projects-test",
  accessKeyId: "x",
  secretAccessKey: "y",
  region: "auto",
  maxBytes: 25 * 1024 * 1024,
  inlineMaxBytes: 5 * 1024 * 1024,
  urlTtlSeconds: 300,
};

// NOTE: With the REAL error handler, mounted the way src/app.ts mounts it, so a deliberate 401 can
// be told apart from an unhandled throw.
const app = new Elysia()
  .onError(({ path, error, code }) => handleApiError({ path, error, code }))
  .use(mcpController);

function knownKey(
  token: string,
  scopes: Array<"read" | "write" | "admin">,
  id = 10n,
) {
  const hash = hashApiKeyToken(token);
  mockApiKeyFindUnique.mockImplementation((args) =>
    Promise.resolve(
      (args as { where: { tokenHash: string } }).where.tokenHash === hash
        ? mockVerifiedKeyRow({ id, scopes })
        : null,
    ),
  );
}

function post(
  body: unknown,
  headers: Record<string, string> = {},
  instance: { handle(r: Request): Promise<Response> } = app,
) {
  return instance.handle(
    new BunRequest("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}

const TOOLS_LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

const MCP_CHALLENGE = `${BEARER_CHALLENGE}, resource_metadata="${protectedResourceMetadataUrl()}"`;

describe("the MCP controller", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  // NOTE: fazer-ai/projects#190. The pointer is what sends an OAuth client to sign in; a client
  // configured with a key header never follows it.
  test("no Bearer is a 401 with the realm and the OAuth discovery pointer", async () => {
    const res = await post(TOOLS_LIST);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(MCP_CHALLENGE);
    expect(await res.json()).toEqual({ error: expect.any(String) });
  });

  test("a session cookie is not a credential here", async () => {
    const res = await post(TOOLS_LIST, {
      Cookie: `${LEGACY_COOKIE_NAME}=whatever`,
    });
    expect(res.status).toBe(401);
    expect(mockApiKeyFindUnique).not.toHaveBeenCalled();
  });

  test("an unknown key is a 401 like a missing one", async () => {
    knownKey(generateApiKeyToken(), ["read"]);
    const res = await post(TOOLS_LIST, {
      Authorization: `Bearer ${generateApiKeyToken()}`,
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(MCP_CHALLENGE);
  });

  test("a database failure while verifying the key is a 503, never a 401", async () => {
    mockApiKeyFindUnique.mockImplementation(() =>
      Promise.reject(new Error("connection refused")),
    );
    const res = await post(TOOLS_LIST, {
      Authorization: `Bearer ${generateApiKeyToken()}`,
    });
    expect(res.status).toBe(503);
  });

  test.each(["GET", "DELETE"])(
    "%s is 405 with Allow: POST, without needing a key",
    async (method) => {
      const res = await app.handle(
        new Request("http://localhost/mcp", { method }),
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      expect(await res.json()).toEqual({ error: expect.any(String) });
    },
  );

  // NOTE: Elysia parses a body only when asked to, and the route opts out on purpose: a parsed body
  // is a consumed stream, and the SDK would then read an empty envelope. A real round trip is what
  // pins that, rather than a comment about the framework.
  test("a real tools/list round-trips, so the body reached the SDK unread", async () => {
    const token = generateApiKeyToken();
    knownKey(token, ["read"]);
    const res = await post(TOOLS_LIST, { Authorization: `Bearer ${token}` });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result?: { tools?: Array<{ name: string }> };
    };
    // NOTE: a key without `admin` is not shown the admin tools (fazer-ai/projects#80).
    expect(body.result?.tools?.map((tool) => tool.name)).toEqual(
      MCP_TOOLS.filter(
        (tool) => tool.scope !== "admin" && (tool.enabled?.() ?? true),
      ).map((tool) => tool.name),
    );

    // NOTE: an admin key (ADMIN owner, admin scope, an expiry) sees every tool.
    const adminToken = generateApiKeyToken();
    const hash = hashApiKeyToken(adminToken);
    mockApiKeyFindUnique.mockImplementation((args) =>
      Promise.resolve(
        (args as { where: { tokenHash: string } }).where.tokenHash === hash
          ? mockVerifiedKeyRow(
              {
                scopes: ["read", "write", "admin"],
                expiresAt: new Date(Date.now() + 60_000),
              },
              {},
              { role: "ADMIN" },
            )
          : null,
      ),
    );
    const adminRes = await post(TOOLS_LIST, {
      Authorization: `Bearer ${adminToken}`,
    });
    const adminBody = (await adminRes.json()) as {
      result?: { tools?: Array<{ name: string }> };
    };
    // NOTE: every tool but the instance operator's (fazer-ai/projects#887), which also need the key's
    // agent to belong to the operator, read from `users` (proven in
    // integration-tests/organizations.suspension.test.ts).
    expect(adminBody.result?.tools?.map((tool) => tool.name)).toEqual(
      MCP_TOOLS.filter(
        (tool) => !tool.operatorOnly && (tool.enabled?.() ?? true),
      ).map((tool) => tool.name),
    );
    expect(MCP_TOOLS.some((tool) => tool.scope === "admin")).toBe(true);
  });

  // NOTE: The SDK's transport happily runs a JSON-RPC batch (an array body), and the rate limiter
  // in front of this route charges one HTTP request regardless of how many messages it carries: an
  // unrejected batch would turn one budget unit into dozens of tool calls. Refused before the
  // transport ever sees it, so the batch never runs at all, not even partially.
  test("a JSON-RPC batch is refused before it reaches the transport", async () => {
    const token = generateApiKeyToken();
    knownKey(token, ["read"]);
    const res = await post([TOOLS_LIST, TOOLS_LIST, TOOLS_LIST], {
      Authorization: `Bearer ${token}`,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: expect.any(String) });
  });

  test("a malformed (non-JSON) body still reaches the transport, which reports its own parse error", async () => {
    const token = generateApiKeyToken();
    knownKey(token, ["read"]);
    const res = await app.handle(
      new BunRequest("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: "not json",
      }),
    );
    // NOTE: The transport's own parse error, a JSON-RPC envelope (`jsonrpc`, `error.code`), not this
    // route's `{ error: string }`: `isBatch` swallowed the parse failure and let the ORIGINAL,
    // still-unread request through rather than answering on its own guess.
    expect(await res.json()).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32700 },
    });
  });

  // NOTE: `isBatch` must not buffer and parse the WHOLE body to answer: doing that (`Request#json()`)
  // would let a body over the transport's own bound successfully parse as a JSON array first,
  // answering our own 400 ("batch not supported") instead of letting the transport's bound reader
  // reject it as 413. A batch-shaped body is used here (a single huge string in an array) so a fix
  // that skips the size check entirely, not just one that mishandles it, is caught too. The body is
  // sized from the bound in force, and the one case runs with attachments off and then on, so it holds
  // whatever `TEST_ATTACHMENTS_S3_*` the environment sets (fazer-ai/projects#363): with them on, the
  // bound is about 14 MiB, and a fixed 5 MiB body was under it.
  test("an oversized body is the transport's own 413, never this route's batch refusal", async () => {
    const original = config.attachments;
    try {
      for (const attachments of [null, ATTACHMENTS_ON]) {
        config.attachments = attachments;
        const token = generateApiKeyToken();
        knownKey(token, ["read"]);
        const oversized = `[${JSON.stringify("x".repeat(mcpMaxRequestBodySize() + 1024 * 1024))}]`;
        const res = await app.handle(
          new BunRequest("http://localhost/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              Authorization: `Bearer ${token}`,
            },
            body: oversized,
          }),
        );
        expect(res.status).toBe(413);
        expect(await res.json()).toMatchObject({ jsonrpc: "2.0", error: {} });
      }
    } finally {
      config.attachments = original;
    }
  });

  // NOTE: With attachments on, the transport reads up to the raised bound (`mcpMaxRequestBodySize`),
  // and the batch guard must read up to the same one: a batch padded past the SDK's 4 MiB default
  // but under the raised bound used to skip the guard and run whole (Codex r4 on #234).
  test("a batch padded past 4 MiB, under the raised bound attachments set, is still refused as a batch", async () => {
    const token = generateApiKeyToken();
    knownKey(token, ["read"]);
    const original = config.attachments;
    config.attachments = ATTACHMENTS_ON;
    try {
      expect(mcpMaxRequestBodySize()).toBeGreaterThan(6 * 1024 * 1024);
      const padded = {
        ...TOOLS_LIST,
        params: { pad: "x".repeat(5 * 1024 * 1024) },
      };
      const res = await post([padded, TOOLS_LIST, TOOLS_LIST], {
        Authorization: `Bearer ${token}`,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: expect.any(String) });
    } finally {
      config.attachments = original;
    }
  });

  test("whoami reports the MCP transport as how the caller came in", async () => {
    const token = generateApiKeyToken();
    knownKey(token, ["read", "write"]);
    const res = await post(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "whoami", arguments: {} },
      },
      { Authorization: `Bearer ${token}` },
    );
    const body = (await res.json()) as {
      result: { structuredContent: Record<string, unknown> };
    };
    expect(body.result.structuredContent).toMatchObject({
      via: "MCP",
      scopes: ["read", "write"],
      user: { id: mockAgent.id.toString(), handle: mockAgent.handle },
    });
  });

  test("MCP calls and REST calls with the same key spend one per-key budget", async () => {
    const token = generateApiKeyToken();
    knownKey(token, ["read"]);
    const limited = new Elysia()
      .onError(({ path, error, code }) => handleApiError({ path, error, code }))
      .use(apiKeyRateLimitMiddleware(3, new DefaultContext()))
      .use(authPlugin)
      .get("/v1/me", () => ({ ok: true }), { requireScope: "read" })
      .use(mcpController);
    const auth = { Authorization: `Bearer ${token}` };

    const rest = () =>
      limited.handle(
        new BunRequest("http://localhost/v1/me", { headers: auth }),
      );
    const statuses = [
      (await rest()).status,
      (await post(TOOLS_LIST, auth, limited)).status,
      (await rest()).status,
      (await post(TOOLS_LIST, auth, limited)).status,
    ];
    expect(statuses).toEqual([200, 200, 200, 429]);
  });
});
