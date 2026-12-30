import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import type { Principal } from "@/api/lib/auth";
import {
  mockActivityCreate,
  mockAgent,
  mockApiKey,
  mockApiKeyAggregate,
  mockApiKeyFindFirst,
  mockApiKeyUpdateMany,
  mockCount,
  mockFindMany,
  mockUser,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { callTool } = await import("@/api/features/mcp/mcp.server");
const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");

// NOTE: every key belongs to an agent (fazer-ai/projects#80): the principal is `mockUser`'s agent.
const principal = (scopes: Principal["scopes"]): Principal => ({
  user: {
    id: mockAgent.id,
    handle: mockAgent.handle,
    name: mockAgent.name,
    email: mockAgent.email,
    kind: mockAgent.kind,
    role: "USER",
    timezone: "Asia/Tokyo",
    ownerId: mockUser.id,
    googlePictureUrl: null,
    photoId: null,
  },
  via: "MCP",
  scopes,
  keyId: mockApiKey.id,
  orgId: 1n,
});

const call = (
  name: string,
  args: Record<string, unknown>,
  scopes: Principal["scopes"],
) => callTool(MCP_TOOLS, name, args, principal(scopes));

const codeOf = (result: Awaited<ReturnType<typeof callTool>>) =>
  (result.structuredContent as { code?: string }).code;

describe("the core tools", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });
  afterEach(() => {
    setSystemTime();
  });

  test("whoami answers for the principal it was handed, with today in the user's timezone", async () => {
    const { todayIn } = await import("@/shared/handles");
    const { weekdayOf } = await import("@/shared/dates");
    // NOTE: the tool and the expectation each read the clock, so it stands still: already the 16th in Tokyo.
    setSystemTime(new Date("2026-10-15T20:00:00.000Z"));
    const result = await call("whoami", {}, ["read"]);
    expect(result.structuredContent).toEqual({
      user: {
        id: mockAgent.id.toString(),
        handle: mockAgent.handle,
        name: mockAgent.name,
        email: mockAgent.email,
        kind: "AGENT",
        role: "USER",
        timezone: "Asia/Tokyo",
        ownerId: mockUser.id.toString(),
        avatarUrl: null,
        // NOTE: read apart from the principal (`principalOwnerOf`); the mock holds no owner row, so
        // it reads null here. integration-tests/avatar.test.ts covers the real one.
        owner: null,
      },
      via: "MCP",
      scopes: ["read"],
      today: todayIn("Asia/Tokyo"),
      todayWeekday: weekdayOf(todayIn("Asia/Tokyo")),
      // NOTE: fazer-ai/projects#651. Where the credential acts and the owner's role there, read from
      // the principal's organization (the mock's organization 1 and its member row).
      organization: { slug: "org", role: "member" },
      locale: null,
    });
  });

  test("there are no key tools: key management is the web session's alone, so api_key_list and api_key_revoke are unknown", async () => {
    // NOTE: fazer-ai/projects#80, decision 6. A leaked key is revoked from the web app.
    expect(
      MCP_TOOLS.map((tool) => tool.name).filter((name) =>
        name.startsWith("api_key_"),
      ),
    ).toEqual([]);
    for (const name of ["api_key_list", "api_key_revoke"]) {
      const result = await call(name, { keyId: mockApiKey.id.toString() }, [
        "read",
        "write",
        "admin",
      ]);
      expect(`${name}: ${codeOf(result)}`).toBe(`${name}: unknown_tool`);
    }
    expect(mockApiKeyFindFirst).not.toHaveBeenCalled();
    expect(mockApiKeyUpdateMany).not.toHaveBeenCalled();
    expect(mockActivityCreate).not.toHaveBeenCalled();
  });

  test("admin_agents_list needs the admin scope: forbidden without it, before anything is read", async () => {
    const result = await call("admin_agents_list", {}, ["read", "write"]);
    expect(codeOf(result)).toBe("forbidden");
    expect(mockFindMany).not.toHaveBeenCalled();
  });

  test("admin_agents_list lists every agent with its owner and keys, never a token", async () => {
    mockFindMany.mockImplementation((() =>
      Promise.resolve([
        {
          ...mockAgent,
          isDefaultAgent: true,
          owner: {
            id: mockUser.id,
            handle: mockUser.handle,
            name: "Gabriel",
            email: mockUser.email,
            role: "ADMIN",
            deactivatedAt: null,
          },
          apiKeys: [
            {
              id: mockApiKey.id,
              name: "claude",
              prefix: mockApiKey.prefix,
              scopes: ["read", "admin"],
              expiresAt: new Date("2026-09-27T00:00:00.000Z"),
              revokedAt: null,
              lastUsedAt: null,
              createdAt: new Date("2026-09-26T00:00:00.000Z"),
            },
          ],
        },
      ])) as unknown as Parameters<typeof mockFindMany.mockImplementation>[0]);
    // NOTE: fazer-ai/projects#985. One agent in the organization, one live admin key in it.
    mockCount.mockImplementation(() => Promise.resolve(1));
    mockApiKeyAggregate.mockImplementation(() =>
      Promise.resolve({ _count: { _all: 1 }, _min: { expiresAt: null } }),
    );
    const result = await call("admin_agents_list", {}, ["read", "admin"]);
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      total: 1,
      page: 1,
      pageSize: 100,
      totalPages: 1,
      liveAdminKeys: 1,
      liveAt: expect.any(String),
      nextAdminExpiry: null,
      data: [
        {
          id: mockAgent.id.toString(),
          handle: mockAgent.handle,
          name: mockAgent.name,
          avatarUrl: null,
          isDefault: true,
          deactivatedAt: null,
          owner: {
            id: mockUser.id.toString(),
            handle: mockUser.handle,
            name: "Gabriel",
            role: "ADMIN",
          },
          apiKeys: [
            {
              id: mockApiKey.id.toString(),
              name: "claude",
              prefix: mockApiKey.prefix,
              scopes: ["read", "admin"],
              expiresAt: "2026-09-27T00:00:00.000Z",
              revokedAt: null,
              lastUsedAt: null,
              createdAt: "2026-09-26T00:00:00.000Z",
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(result.structuredContent)).not.toContain("token");
  });

  test("changes_since refuses a cursor past the ceiling as unprocessable", async () => {
    const result = await call(
      "changes_since",
      { since: "9223372036854775808" },
      ["read"],
    );
    expect(codeOf(result)).toBe("unprocessable");
  });
});
