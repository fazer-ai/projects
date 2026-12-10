import { beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import {
  mockApiKey,
  mockApiKeyFindUnique,
  mockApiKeyUpdateMany,
  mockFindUnique,
  mockOrganizationMemberFindUnique,
  mockUser,
  mockVerifiedKeyRow,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { authPlugin, bearerChallenge, LEGACY_COOKIE_NAME } = await import(
  "@/api/lib/auth"
);
const { generateApiKeyToken, hashApiKeyToken } = await import(
  "@/api/features/core/api-keys/api-keys.service"
);

// NOTE: Built with Bun's native Request: happy-dom's drops `Cookie` as a forbidden request header
// (docs/testing.md), so every request here that carries a session or a token uses BunRequest.
const withHeaders = (
  url: string,
  headers: Record<string, string>,
  init: RequestInit = {},
) => new BunRequest(url, { ...init, headers: { ...init.headers, ...headers } });

const cookieRequest = (url: string, token: string, init: RequestInit = {}) =>
  withHeaders(url, { Cookie: `${LEGACY_COOKIE_NAME}=${token}` }, init);

const bearerRequest = (url: string, token: string, init: RequestInit = {}) =>
  withHeaders(url, { Authorization: `Bearer ${token}` }, init);

const probe = () =>
  new Elysia()
    .use(authPlugin)
    .post("/session", async ({ setAuthCookie, body }) => ({
      token: await setAuthCookie({
        ...mockUser,
        ...(body as Partial<typeof mockUser>),
      }),
    }))
    .get("/who", async ({ resolvePrincipal }) => {
      const principal = await resolvePrincipal();
      return principal
        ? {
            via: principal.via,
            scopes: principal.scopes,
            userId: principal.user.id.toString(),
            handle: principal.user.handle,
            kind: principal.user.kind,
          }
        : { via: null };
    })
    .get(
      "/read",
      async ({ requirePrincipal }) => ({
        via: (await requirePrincipal()).via,
      }),
      { requireScope: "read" },
    )
    .post("/write", () => ({ ok: true }), { requireScope: "write" })
    .get("/admin", () => ({ ok: true }), { requireScope: "admin" });

async function sessionToken(
  app: ReturnType<typeof probe>,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await app.handle(
    new Request("http://localhost/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(overrides),
    }),
  );
  return (await res.json()).token;
}

const MINUTE = 60_000;

// NOTE: What the verify query hands back: the key row, its agent and the agent's owner.
const keyRow = mockVerifiedKeyRow;

describe("resolvePrincipal", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("cookie session resolves to a WEB principal with read and write", async () => {
    const app = probe();
    mockFindUnique.mockResolvedValue({ ...mockUser, role: "USER" });
    const token = await sessionToken(app);

    const res = await app.handle(cookieRequest("http://localhost/who", token));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      via: "WEB",
      scopes: ["read", "write"],
      userId: "1",
      handle: "test",
      kind: "HUMAN",
    });
  });

  // NOTE: `admin` is the organization's (fazer-ai/projects#646): an owner or admin of it holds it,
  // whatever `users.role`; the instance operator who is only a member does not.
  test("cookie session of an owner or admin of the organization also carries the admin scope", async () => {
    const app = probe();
    mockFindUnique.mockResolvedValue({ ...mockUser, role: "USER" });
    mockOrganizationMemberFindUnique.mockResolvedValue({ role: "owner" });
    const token = await sessionToken(app, { role: "ADMIN" });

    const res = await app.handle(cookieRequest("http://localhost/who", token));
    expect((await res.json()).scopes).toEqual(["read", "write", "admin"]);
  });

  test("cookie session of the operator who is only a member carries no admin scope", async () => {
    const app = probe();
    mockFindUnique.mockResolvedValue({ ...mockUser, role: "ADMIN" });
    mockOrganizationMemberFindUnique.mockResolvedValue({ role: "member" });
    const token = await sessionToken(app, { role: "ADMIN" });

    const res = await app.handle(cookieRequest("http://localhost/who", token));
    expect((await res.json()).scopes).toEqual(["read", "write"]);
  });

  test("cookie session of a deactivated user resolves to no principal", async () => {
    const app = probe();
    mockFindUnique.mockResolvedValue({
      ...mockUser,
      deactivatedAt: new Date("2026-09-01"),
    });
    const token = await sessionToken(app);

    const res = await app.handle(cookieRequest("http://localhost/who", token));
    expect(await res.json()).toEqual({ via: null });
  });

  test("cookie session pointing at an AGENT row resolves to no principal", async () => {
    const app = probe();
    mockFindUnique.mockResolvedValue({ ...mockUser, kind: "AGENT" });
    const token = await sessionToken(app);

    const res = await app.handle(cookieRequest("http://localhost/who", token));
    expect(await res.json()).toEqual({ via: null });
  });

  test("valid Bearer token resolves to an API_KEY principal with the key's scopes", async () => {
    const app = probe();
    const token = generateApiKeyToken();
    mockApiKeyFindUnique.mockResolvedValue(
      keyRow({ scopes: ["read"] }, { handle: "ops-bot", kind: "AGENT" }),
    );

    const res = await app.handle(bearerRequest("http://localhost/who", token));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      via: "API_KEY",
      scopes: ["read"],
      userId: "2",
      handle: "ops-bot",
      kind: "AGENT",
    });
    // NOTE: looked up by the hash, never by the token itself.
    const call = mockApiKeyFindUnique.mock.calls[0]?.[0] as {
      where: { tokenHash: string };
    };
    expect(call.where.tokenHash).toBe(hashApiKeyToken(token));
    expect(Bun.inspect(call)).not.toContain(token);
  });

  test("Bearer takes precedence over the cookie, even when the Bearer token is invalid", async () => {
    const app = probe();
    mockFindUnique.mockResolvedValue({ ...mockUser });
    const session = await sessionToken(app);
    mockApiKeyFindUnique.mockResolvedValue(null);

    const res = await app.handle(
      withHeaders("http://localhost/read", {
        Cookie: `${LEGACY_COOKIE_NAME}=${session}`,
        Authorization: `Bearer ${generateApiKeyToken()}`,
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(bearerChallenge());
  });

  test("an empty Bearer credential is refused instead of falling back to the cookie", async () => {
    const app = probe();
    mockFindUnique.mockResolvedValue({ ...mockUser });
    const session = await sessionToken(app);
    for (const header of ["Bearer", "Bearer ", "bearer   "]) {
      const res = await app.handle(
        withHeaders("http://localhost/read", {
          Cookie: `${LEGACY_COOKIE_NAME}=${session}`,
          Authorization: header,
        }),
      );
      expect(`${JSON.stringify(header)}: ${res.status}`).toBe(
        `${JSON.stringify(header)}: 401`,
      );
      expect(res.headers.get("www-authenticate")).toBe(bearerChallenge());
    }
    // NOTE: nothing to look up: an empty token never reaches the database.
    expect(mockApiKeyFindUnique).not.toHaveBeenCalled();
    // NOTE: a different scheme is not a Bearer attempt, so the cookie still applies.
    const basic = await app.handle(
      withHeaders("http://localhost/read", {
        Cookie: `${LEGACY_COOKIE_NAME}=${session}`,
        Authorization: "Basic dXNlcjpwYXNz",
      }),
    );
    expect(basic.status).toBe(200);
  });

  test("a database failure while verifying a Bearer token is a 503, never an invalid credential", async () => {
    const app = probe();
    mockApiKeyFindUnique.mockRejectedValue(new Error("connection refused"));
    const res = await app.handle(
      bearerRequest("http://localhost/read", generateApiKeyToken()),
    );
    // NOTE: the probe has no onError, so the thrown ServiceUnavailableError surfaces as Elysia's
    // default 500 here; what matters is that it is NOT the 401 an invalid credential gets. The
    // mapping to 503 is asserted on the real app in apiKeyRateLimit.test.ts.
    expect(res.status).not.toBe(401);
    expect(res.headers.get("www-authenticate")).toBeNull();
  });

  test("a revoked key is refused with 401 and the Bearer challenge", async () => {
    const app = probe();
    mockApiKeyFindUnique.mockResolvedValue(
      keyRow({ revokedAt: new Date("2026-09-01") }),
    );

    const res = await app.handle(
      bearerRequest("http://localhost/read", generateApiKeyToken()),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(bearerChallenge());
    expect(await res.json()).toEqual({ error: expect.any(String) });
  });

  test("an expired key is refused with 401; one that has not expired yet is accepted", async () => {
    const app = probe();
    mockApiKeyFindUnique.mockResolvedValue(
      keyRow({ expiresAt: new Date(Date.now() - 1_000) }),
    );
    const expired = await app.handle(
      bearerRequest("http://localhost/read", generateApiKeyToken()),
    );
    expect(expired.status).toBe(401);
    expect(expired.headers.get("www-authenticate")).toBe(bearerChallenge());

    mockApiKeyFindUnique.mockResolvedValue(
      keyRow({ expiresAt: new Date(Date.now() + MINUTE) }),
    );
    const alive = await app.handle(
      bearerRequest("http://localhost/read", generateApiKeyToken()),
    );
    expect(alive.status).toBe(200);
  });

  test("a key is refused with 401 when its agent is deactivated, its owner is deactivated or missing, or it sits on a human row", async () => {
    const app = probe();
    const cases: Array<[string, ReturnType<typeof keyRow>]> = [
      [
        "deactivated agent",
        keyRow({}, { deactivatedAt: new Date("2026-09-01") }),
      ],
      [
        "deactivated owner",
        keyRow({}, {}, { deactivatedAt: new Date("2026-09-01") }),
      ],
      ["no owner", keyRow({}, { ownerId: null }, null)],
      ["owner that is not a human", keyRow({}, {}, { kind: "AGENT" })],
      // NOTE: a personal key left on a human row authenticates nobody (fazer-ai/projects#80).
      [
        "human row",
        keyRow({}, { ...mockUser, kind: "HUMAN", ownerId: null }, null),
      ],
    ];
    for (const [label, row] of cases) {
      mockApiKeyFindUnique.mockResolvedValue(row);
      const res = await app.handle(
        bearerRequest("http://localhost/read", generateApiKeyToken()),
      );
      expect(`${label}: ${res.status}`).toBe(`${label}: 401`);
      expect(res.headers.get("www-authenticate")).toBe(bearerChallenge());
    }
  });

  test("an unknown token, a revoked key and a malformed Bearer produce the same 401 body", async () => {
    const app = probe();
    mockApiKeyFindUnique.mockResolvedValue(null);
    const unknown = await app.handle(
      bearerRequest("http://localhost/read", generateApiKeyToken()),
    );
    mockApiKeyFindUnique.mockResolvedValue(
      keyRow({ revokedAt: new Date("2026-09-01") }),
    );
    const revoked = await app.handle(
      bearerRequest("http://localhost/read", generateApiKeyToken()),
    );
    const malformed = await app.handle(
      bearerRequest("http://localhost/read", "abc"),
    );

    for (const res of [unknown, revoked, malformed]) {
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(bearerChallenge());
    }
    const bodies = await Promise.all(
      [unknown, revoked, malformed].map((r) => r.text()),
    );
    expect(new Set(bodies).size).toBe(1);
    // NOTE: a malformed token never reaches the database.
    expect(mockApiKeyFindUnique).toHaveBeenCalledTimes(2);
  });

  test("the admin scope on a key counts only while the agent's OWNER is an owner or admin of the key's organization and the key expires", async () => {
    const app = probe();
    const scopesOf = async (row: ReturnType<typeof keyRow>) => {
      mockApiKeyFindUnique.mockResolvedValue(row);
      const res = await app.handle(
        bearerRequest("http://localhost/who", generateApiKeyToken()),
      );
      return (await res.json()).scopes;
    };
    const admin = {
      scopes: ["read", "write", "admin"] as Array<"read" | "write" | "admin">,
    };
    const expiring = { ...admin, expiresAt: new Date(Date.now() + MINUTE) };

    expect(await scopesOf(keyRow(expiring, {}, { role: "USER" }))).toEqual([
      "read",
      "write",
    ]);
    expect(await scopesOf(keyRow(expiring, {}, { role: "ADMIN" }))).toEqual([
      "read",
      "write",
      "admin",
    ]);
    // NOTE: the role in the key's organization is what counts, never `users.role` (#646).
    expect(
      await scopesOf(keyRow(expiring, {}, { role: "USER", orgRole: "owner" })),
    ).toEqual(["read", "write", "admin"]);
    expect(
      await scopesOf(
        keyRow(expiring, {}, { role: "ADMIN", orgRole: "member" }),
      ),
    ).toEqual(["read", "write"]);
    // NOTE: fazer-ai/projects#649: an owner who is no member of the key's organization (removed from
    // it) leaves the key authenticating nobody, whatever it holds.
    expect(
      await scopesOf(keyRow(expiring, {}, { role: "ADMIN", orgRole: null })),
    ).toBeUndefined();
    // NOTE: the agent's own role is never what counts.
    expect(
      await scopesOf(keyRow(expiring, { role: "ADMIN" }, { role: "USER" })),
    ).toEqual(["read", "write"]);
    // NOTE: an admin key with no expiry is one the API refuses to mint; should one exist, its
    // admin is not trusted.
    expect(
      await scopesOf(
        keyRow({ ...admin, expiresAt: null }, {}, { role: "ADMIN" }),
      ),
    ).toEqual(["read", "write"]);
  });

  test("lastUsedAt is stamped when stale or empty, and left alone within the minute", async () => {
    const app = probe();
    const hit = async () => {
      await app.handle(
        bearerRequest("http://localhost/read", generateApiKeyToken()),
      );
      // NOTE: the stamp is fire-and-forget, so give the microtask a turn.
      await Bun.sleep(5);
    };

    mockApiKeyFindUnique.mockResolvedValue(keyRow({ lastUsedAt: null }));
    await hit();
    expect(mockApiKeyUpdateMany).toHaveBeenCalledTimes(1);

    mockApiKeyFindUnique.mockResolvedValue(
      keyRow({ lastUsedAt: new Date(Date.now() - 10_000) }),
    );
    await hit();
    expect(mockApiKeyUpdateMany).toHaveBeenCalledTimes(1);

    mockApiKeyFindUnique.mockResolvedValue(
      keyRow({ lastUsedAt: new Date(Date.now() - 2 * MINUTE) }),
    );
    await hit();
    expect(mockApiKeyUpdateMany).toHaveBeenCalledTimes(2);
    // NOTE: the WHERE repeats the throttle so two replicas racing cannot both write.
    const call = mockApiKeyUpdateMany.mock.calls[1]?.[0] as {
      where: Record<string, unknown>;
      data: { lastUsedAt: Date };
    };
    expect(call.where.id).toBe(mockApiKey.id);
    expect(Bun.inspect(call.where)).toContain("lastUsedAt");
    expect(call.data.lastUsedAt).toBeInstanceOf(Date);
  });
});

describe("requireScope", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("401 with the Bearer challenge when no credential is presented", async () => {
    const res = await probe().handle(new Request("http://localhost/read"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(bearerChallenge());
    expect(await res.json()).toEqual({ error: expect.any(String) });
  });

  test("403 when the scope is missing: a read-only key on a write route", async () => {
    mockApiKeyFindUnique.mockResolvedValue(keyRow({ scopes: ["read"] }));
    const res = await probe().handle(
      bearerRequest("http://localhost/write", generateApiKeyToken(), {
        method: "POST",
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: expect.any(String) });
  });

  test("the same write route passes with a plain USER's cookie", async () => {
    const app = probe();
    mockFindUnique.mockResolvedValue({ ...mockUser, role: "USER" });
    const token = await sessionToken(app);
    const res = await app.handle(
      cookieRequest("http://localhost/write", token, { method: "POST" }),
    );
    expect(res.status).toBe(200);
  });

  test("admin route: 403 for a USER cookie and for a USER key that declares admin", async () => {
    const app = probe();
    mockFindUnique.mockResolvedValue({ ...mockUser, role: "USER" });
    const token = await sessionToken(app);
    const byCookie = await app.handle(
      cookieRequest("http://localhost/admin", token),
    );
    expect(byCookie.status).toBe(403);

    mockApiKeyFindUnique.mockResolvedValue(
      keyRow(
        {
          scopes: ["read", "write", "admin"],
          expiresAt: new Date(Date.now() + MINUTE),
        },
        {},
        { role: "USER" },
      ),
    );
    const byKey = await app.handle(
      bearerRequest("http://localhost/admin", generateApiKeyToken()),
    );
    expect(byKey.status).toBe(403);
  });

  test("admin route: an organization admin's cookie passes, their key passes only when it declares the admin scope", async () => {
    const app = probe();
    mockFindUnique.mockResolvedValue({ ...mockUser, role: "ADMIN" });
    mockOrganizationMemberFindUnique.mockResolvedValue({ role: "admin" });
    const token = await sessionToken(app, { role: "ADMIN" });
    expect(
      (await app.handle(cookieRequest("http://localhost/admin", token))).status,
    ).toBe(200);

    mockApiKeyFindUnique.mockResolvedValue(
      keyRow(
        { scopes: ["read", "write"], expiresAt: new Date(Date.now() + MINUTE) },
        {},
        { role: "ADMIN" },
      ),
    );
    expect(
      (
        await app.handle(
          bearerRequest("http://localhost/admin", generateApiKeyToken()),
        )
      ).status,
    ).toBe(403);

    mockApiKeyFindUnique.mockResolvedValue(
      keyRow(
        {
          scopes: ["read", "write", "admin"],
          expiresAt: new Date(Date.now() + MINUTE),
        },
        {},
        { role: "ADMIN" },
      ),
    );
    expect(
      (
        await app.handle(
          bearerRequest("http://localhost/admin", generateApiKeyToken()),
        )
      ).status,
    ).toBe(200);
  });
});
