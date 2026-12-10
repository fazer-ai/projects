import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mockActivityCreate,
  mockApiKey,
  mockApiKeyCreate,
  mockApiKeyFindFirst,
  mockApiKeyFindUniqueOrThrow,
  mockApiKeyUpdateMany,
  prismaMock,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const {
  API_KEY_TOKEN_RE,
  apiKeyPrefixOf,
  createApiKey,
  generateApiKeyToken,
  hashApiKeyToken,
  LAST_USED_THROTTLE_MS,
  revokeApiKey,
  shouldTouchLastUsed,
} = await import("@/api/features/core/api-keys/api-keys.service");

describe("api key tokens", () => {
  test("a token is fzp_ plus 32 random bytes in base64url, unique per call", () => {
    const a = generateApiKeyToken();
    const b = generateApiKeyToken();
    expect(a).toMatch(/^fzp_[A-Za-z0-9_-]{43}$/);
    expect(API_KEY_TOKEN_RE.test(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(Buffer.from(a.slice(4), "base64url")).toHaveLength(32);
  });

  test("the stored hash is sha256 hex of the whole token", () => {
    const token = generateApiKeyToken();
    const hash = hashApiKeyToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(createHash("sha256").update(token).digest("hex"));
  });

  test("the prefix is the first 12 characters of the token", () => {
    const token = generateApiKeyToken();
    expect(apiKeyPrefixOf(token)).toBe(token.slice(0, 12));
    expect(apiKeyPrefixOf(token)).toHaveLength(12);
  });

  test("the token shape check rejects anything that is not a full token", () => {
    for (const bad of [
      "",
      "abc",
      "fzp_",
      `fzp_${"a".repeat(42)}`,
      `fzp_${"a".repeat(44)}`,
      `fzq_${"a".repeat(43)}`,
      `fzp_${"a".repeat(42)}=`,
    ]) {
      expect(`${bad}: ${API_KEY_TOKEN_RE.test(bad)}`).toBe(`${bad}: false`);
    }
  });
});

describe("createApiKey", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("persists the hash and the prefix, never the token, and returns the token once", async () => {
    mockApiKeyCreate.mockImplementation((args) =>
      Promise.resolve({
        ...mockApiKey,
        ...(args as { data: Record<string, unknown> }).data,
        id: BigInt(42),
      }),
    );

    const created = await createApiKey({
      orgId: 1n,
      userId: BigInt(1),
      createdByUserId: BigInt(1),
      name: "laptop",
      scopes: ["read", "write"],
      expiresAt: null,
      actorId: BigInt(1),
      actorVia: "WEB",
    });

    expect(created.token).toMatch(/^fzp_/);
    expect(created.id).toBe(BigInt(42));
    expect(created.prefix).toBe(created.token.slice(0, 12));

    const call = mockApiKeyCreate.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(call.data.tokenHash).toBe(hashApiKeyToken(created.token));
    expect(call.data.prefix).toBe(created.prefix);
    expect(call.data.name).toBe("laptop");
    expect(call.data.scopes).toEqual(["read", "write"]);
    expect(call.data.userId).toBe(BigInt(1));
    expect(call.data.createdByUserId).toBe(BigInt(1));
    expect(Bun.inspect(call)).not.toContain(created.token);

    // NOTE: The activity is written through the SAME client as the insert (the mock routes both to
    // the shared mocks through `$transaction`), and it carries the prefix, never the token or its
    // hash: anything holding `read` can see the feed.
    const activity = mockActivityCreate.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(activity.data.action).toBe("api_key.created");
    expect(activity.data.entityType).toBe("USER");
    expect(activity.data.entityId).toBe(BigInt(1));
    expect(activity.data.actorVia).toBe("WEB");
    expect(Bun.inspect(activity)).not.toContain(created.token);
    expect(Bun.inspect(activity)).toContain(created.prefix);
  });

  test("the key and its activity are written through ONE client", async () => {
    // NOTE: The mutation and its activity have to commit together (the table is the audit trail AND
    // the outbox), and the shared mock routes `$transaction` back to itself, so a test asserting on
    // the shared mocks cannot tell one client from two. This one hands the callback a SENTINEL and
    // checks that both writes landed on it: with two separate statements on the singleton, the key
    // would survive an activity that failed.
    const seen: string[] = [];
    const sentinel = {
      // NOTE: the agent's row, taken first (fazer-ai/projects#649); an agent with no owner skips the
      // membership read.
      $queryRaw: async () => {
        seen.push("agent.lock");
        return [{ ownerId: null }];
      },
      apiKey: {
        create: async () => {
          seen.push("apiKey.create");
          return { ...mockApiKey, id: BigInt(7) };
        },
      },
      activity: {
        create: async () => {
          seen.push("activity.create");
          return { id: BigInt(1) };
        },
      },
    };
    const original = prismaMock.$transaction;
    prismaMock.$transaction = (async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(sentinel)) as typeof prismaMock.$transaction;
    try {
      await createApiKey({
        orgId: 1n,
        userId: BigInt(1),
        createdByUserId: BigInt(1),
        name: "laptop",
        scopes: ["read"],
        expiresAt: null,
        actorId: BigInt(1),
        actorVia: "WEB",
      });
    } finally {
      prismaMock.$transaction = original;
    }

    expect(seen).toEqual(["agent.lock", "apiKey.create", "activity.create"]);
    expect(mockApiKeyCreate).toHaveBeenCalledTimes(0);
    expect(mockActivityCreate).toHaveBeenCalledTimes(0);
  });

  test("a caller already inside a transaction gets its client used, not a second one", async () => {
    const seen: string[] = [];
    const client = {
      // NOTE: the agent's row, taken first (fazer-ai/projects#649); an agent with no owner skips the
      // membership read.
      $queryRaw: async () => {
        seen.push("agent.lock");
        return [{ ownerId: null }];
      },
      apiKey: {
        create: async () => {
          seen.push("apiKey.create");
          return { ...mockApiKey, id: BigInt(9) };
        },
      },
      activity: {
        create: async () => {
          seen.push("activity.create");
          return { id: BigInt(2) };
        },
      },
    };
    let openedItsOwn = false;
    const original = prismaMock.$transaction;
    prismaMock.$transaction = (async (
      fn: (tx: unknown) => Promise<unknown>,
    ) => {
      openedItsOwn = true;
      return fn(prismaMock);
    }) as typeof prismaMock.$transaction;
    try {
      await createApiKey({
        orgId: 1n,
        userId: BigInt(1),
        createdByUserId: BigInt(1),
        name: "laptop",
        scopes: ["read"],
        expiresAt: null,
        actorId: BigInt(1),
        actorVia: "WEB",
        client: client as never,
      });
    } finally {
      prismaMock.$transaction = original;
    }

    // NOTE: an idempotent write commits the key, its activity and the recorded response together;
    // opening a nested transaction here would put the work outside the one the ledger is in.
    expect(seen).toEqual(["agent.lock", "apiKey.create", "activity.create"]);
    expect(openedItsOwn).toBe(false);
  });
});

describe("revokeApiKey", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("revokes a live key owned by the caller, and the activity names the key by id and prefix", async () => {
    mockApiKeyUpdateMany.mockResolvedValue({ count: 1 });
    mockApiKeyFindUniqueOrThrow.mockResolvedValue({ prefix: "fzp_abc12345" });
    const result = await revokeApiKey({
      userId: BigInt(1),
      keyId: BigInt(10),
      orgId: 1n,
      actorId: BigInt(1),
      actorVia: "WEB",
    });
    expect(result).toBe("revoked");
    expect(mockActivityCreate).toHaveBeenCalledTimes(1);
    // NOTE: the same pair the creation records, so the two lines of one key's life match and a
    // person can tell WHICH key was revoked from the feed alone.
    const activity = mockActivityCreate.mock.calls[0]?.[0] as {
      data: { action: string; meta: unknown };
    };
    expect(activity.data.action).toBe("api_key.revoked");
    expect(activity.data.meta).toEqual({ keyId: "10", prefix: "fzp_abc12345" });
    const call = mockApiKeyUpdateMany.mock.calls[0]?.[0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(call.where).toMatchObject({
      id: BigInt(10),
      userId: BigInt(1),
      orgId: 1n,
      revokedAt: null,
    });
    expect(call.data.revokedAt).toBeInstanceOf(Date);
  });

  test("a second revoke is idempotent and does not rewrite revokedAt", async () => {
    mockApiKeyUpdateMany.mockResolvedValue({ count: 0 });
    mockApiKeyFindFirst.mockResolvedValue({
      ...mockApiKey,
      revokedAt: new Date("2026-09-01"),
    });
    const result = await revokeApiKey({
      userId: BigInt(1),
      keyId: BigInt(10),
      orgId: 1n,
      actorId: BigInt(1),
      actorVia: "WEB",
    });
    expect(result).toBe("already_revoked");
    expect(mockApiKeyUpdateMany).toHaveBeenCalledTimes(1);
    // NOTE: Nothing changed, so nothing is recorded: the feed would otherwise carry a second
    // "revoked" for an event that never happened.
    expect(mockActivityCreate).toHaveBeenCalledTimes(0);
  });

  test("a key that is not the caller's is reported as not found", async () => {
    mockApiKeyUpdateMany.mockResolvedValue({ count: 0 });
    mockApiKeyFindFirst.mockResolvedValue(null);
    const result = await revokeApiKey({
      userId: BigInt(2),
      keyId: BigInt(10),
      orgId: 1n,
      actorId: BigInt(2),
      actorVia: "API_KEY",
    });
    expect(result).toBe("not_found");
    expect(mockActivityCreate).toHaveBeenCalledTimes(0);
    const call = mockApiKeyFindFirst.mock.calls[0]?.[0] as {
      where: Record<string, unknown>;
    };
    expect(call.where).toMatchObject({
      id: BigInt(10),
      userId: BigInt(2),
      orgId: 1n,
    });
  });
});

describe("shouldTouchLastUsed", () => {
  test("stamps when never used or older than the throttle, skips within it", () => {
    const now = new Date("2026-09-18T12:00:00Z");
    expect(shouldTouchLastUsed(null, now)).toBe(true);
    expect(
      shouldTouchLastUsed(
        new Date(now.getTime() - LAST_USED_THROTTLE_MS - 1),
        now,
      ),
    ).toBe(true);
    expect(
      shouldTouchLastUsed(new Date(now.getTime() - LAST_USED_THROTTLE_MS), now),
    ).toBe(false);
    expect(shouldTouchLastUsed(new Date(now.getTime() - 1_000), now)).toBe(
      false,
    );
    expect(LAST_USED_THROTTLE_MS).toBe(60_000);
  });
});
