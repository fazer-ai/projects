import { beforeEach, describe, expect, test } from "bun:test";
import {
  mockIdempotencyCreate,
  mockIdempotencyDelete,
  mockIdempotencyDeleteMany,
  mockIdempotencyFindUnique,
  mockIdempotencyUpdateMany,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { encryptJson } = await import("@/api/lib/crypto");

const {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_TTL_MS,
  isValidIdempotencyKey,
  purgeExpiredIdempotencyKeys,
  requestHashOf,
  withIdempotency,
} = await import("@/api/lib/idempotency");

beforeEach(() => {
  resetPrismaMocks();
});

const PRINCIPAL = 7n;

describe("requestHashOf", () => {
  test("is stable across key order and insignificant whitespace in the body", () => {
    const a = requestHashOf("POST", "/api/v1/me/api-keys", {
      name: "laptop",
      scopes: ["read", "write"],
    });
    const b = requestHashOf("POST", "/api/v1/me/api-keys", {
      scopes: ["read", "write"],
      name: "laptop",
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  test("changes with the method, the path and any value in the body", () => {
    const base = requestHashOf("POST", "/api/v1/me/api-keys", { name: "a" });
    const others = [
      requestHashOf("PATCH", "/api/v1/me/api-keys", { name: "a" }),
      requestHashOf("POST", "/api/v1/admin/agents", { name: "a" }),
      requestHashOf("POST", "/api/v1/me/api-keys", { name: "b" }),
      requestHashOf("POST", "/api/v1/me/api-keys", {}),
    ];
    expect(new Set([base, ...others]).size).toBe(others.length + 1);
  });

  // NOTE: array order IS significant: `["read","write"]` and `["write","read"]` are the same key
  // set, but canonicalizing that away would be the idempotency layer deciding what two requests
  // mean. The 422 for a different hash is the safe answer; the caller resends the same bytes.
  test("array order is part of the request", () => {
    expect(requestHashOf("POST", "/p", { s: ["read", "write"] })).not.toBe(
      requestHashOf("POST", "/p", { s: ["write", "read"] }),
    );
  });
});

describe("isValidIdempotencyKey", () => {
  test("accepts 1 to 128 characters and refuses anything else", () => {
    expect(IDEMPOTENCY_KEY_MAX_LENGTH).toBe(128);
    expect(isValidIdempotencyKey("a")).toBe(true);
    expect(isValidIdempotencyKey("x".repeat(128))).toBe(true);
    expect(isValidIdempotencyKey("x".repeat(129))).toBe(false);
    expect(isValidIdempotencyKey("")).toBe(false);
    // NOTE: whitespace-only is not a key: it would collide with every other whitespace-only key.
    expect(isValidIdempotencyKey("   ")).toBe(false);
  });
});

describe("withIdempotency", () => {
  const run = async () => ({ status: 201, body: { id: "1", token: "fzp_x" } });

  test("reserves the key BEFORE running the body, and returns what the body returned", async () => {
    const order: string[] = [];
    mockIdempotencyCreate.mockImplementation(async () => {
      order.push("reserve");
      return { id: 1n };
    });

    const result = await withIdempotency({
      orgId: 1n,
      principalUserId: PRINCIPAL,
      key: "k1",
      requestHash: "h1",
      run: async () => {
        order.push("run");
        return { status: 201, body: { id: "1" } };
      },
    });

    // NOTE: the reservation is what makes a concurrent second call a 409 instead of a second
    // execution, so it cannot happen after the work.
    expect(order).toEqual(["reserve", "run"]);
    expect(result.outcome).toBe("executed");
    expect(result.response).toEqual({ status: 201, body: { id: "1" } });
  });

  test("records the response so a replay can answer without running the body again", async () => {
    await withIdempotency({
      orgId: 1n,
      principalUserId: PRINCIPAL,
      key: "k1",
      requestHash: "h1",
      run,
    });

    expect(mockIdempotencyUpdateMany).toHaveBeenCalledTimes(1);
    const args = mockIdempotencyUpdateMany.mock.calls[0]?.[0] as {
      where: unknown;
      data: { responseStatus: number; responseBody: string };
    };
    // NOTE: by the reservation's own id, and only while incomplete. By key, a worker that stalled
    // past the staleness window would complete (and overwrite) the reservation a retry took over.
    expect(args.where).toEqual({ id: 1n, completedAt: null });
    expect(args.data.responseStatus).toBe(201);
    // NOTE: the stored body is CIPHERTEXT. The replay of `POST /me/api-keys` has to return the same
    // token (the issue says so), which means a live credential sits in this table for 24 h; issue
    // #2 established that a token is never at rest in the clear, and this is the same token.
    expect(args.data.responseBody).not.toContain("fzp_x");
  });

  test("replays a completed row with the same status and body, without running again", async () => {
    let ran = 0;
    const stored = await withIdempotency({
      orgId: 1n,
      principalUserId: PRINCIPAL,
      key: "k1",
      requestHash: "h1",
      run,
    });
    const updateArgs = mockIdempotencyUpdateMany.mock.calls[0]?.[0] as {
      data: { responseBody: string };
    };
    const encrypted = updateArgs.data.responseBody;

    mockIdempotencyCreate.mockImplementation(() => {
      throw uniqueViolation();
    });
    mockIdempotencyFindUnique.mockResolvedValue({
      requestHash: "h1",
      responseStatus: 201,
      responseBody: encrypted,
      completedAt: new Date(),
    });

    const replay = await withIdempotency({
      orgId: 1n,
      principalUserId: PRINCIPAL,
      key: "k1",
      requestHash: "h1",
      run: async () => {
        ran += 1;
        return { status: 201, body: { id: "other" } };
      },
    });

    expect(ran).toBe(0);
    expect(replay.outcome).toBe("replayed");
    expect(replay.response).toEqual(stored.response);
  });

  test("answers mismatch for the same key with a different request, without running", async () => {
    let ran = 0;
    mockIdempotencyCreate.mockImplementation(() => {
      throw uniqueViolation();
    });
    mockIdempotencyFindUnique.mockResolvedValue({
      requestHash: "h1",
      responseStatus: 201,
      responseBody: null,
      completedAt: new Date(),
    });

    const result = await withIdempotency({
      orgId: 1n,
      principalUserId: PRINCIPAL,
      key: "k1",
      requestHash: "DIFFERENT",
      run: async () => {
        ran += 1;
        return { status: 201, body: {} };
      },
    });

    expect(ran).toBe(0);
    expect(result.outcome).toBe("mismatch");
  });

  test("answers conflict while the first request is still in flight", async () => {
    let ran = 0;
    mockIdempotencyCreate.mockImplementation(() => {
      throw uniqueViolation();
    });
    // NOTE: reserved, never completed: another request holds the key right now.
    mockIdempotencyFindUnique.mockResolvedValue({
      requestHash: "h1",
      responseStatus: null,
      responseBody: null,
      completedAt: null,
    });

    const result = await withIdempotency({
      orgId: 1n,
      principalUserId: PRINCIPAL,
      key: "k1",
      requestHash: "h1",
      run: async () => {
        ran += 1;
        return { status: 201, body: {} };
      },
    });

    expect(ran).toBe(0);
    expect(result.outcome).toBe("conflict");
  });

  test("releases the reservation when the body throws, so a retry is not stuck on 409", async () => {
    const boom = new Error("handler blew up");
    expect(
      withIdempotency({
        orgId: 1n,
        principalUserId: PRINCIPAL,
        key: "k1",
        requestHash: "h1",
        run: async () => {
          throw boom;
        },
      }),
    ).rejects.toThrow("handler blew up");

    await Bun.sleep(0);
    // NOTE: our own row only, and only while incomplete: never `delete({ where: key })`, which
    // would remove the reservation a retry took over from a stalled worker.
    expect(mockIdempotencyDelete).not.toHaveBeenCalled();
    expect(mockIdempotencyDeleteMany).toHaveBeenCalledTimes(1);
    expect(mockIdempotencyDeleteMany).toHaveBeenCalledWith({
      where: { id: 1n, completedAt: null },
    });
  });

  test("a worker superseded while it ran does not commit, and answers what the replacement recorded", async () => {
    let released = 0;
    // NOTE: the reservation is gone (taken over) by the time the worker tries to complete it.
    mockIdempotencyUpdateMany.mockResolvedValue({ count: 0 });
    mockIdempotencyFindUnique.mockResolvedValue({
      requestHash: "h1",
      responseStatus: 201,
      responseBody: encryptJson({ id: "replacement" }),
      completedAt: new Date(),
    });
    mockIdempotencyDeleteMany.mockImplementation(async () => {
      released += 1;
      return { count: 0 };
    });

    const result = await withIdempotency({
      orgId: 1n,
      principalUserId: PRINCIPAL,
      key: "k1",
      requestHash: "h1",
      run: async () => ({ status: 201, body: { id: "superseded" } }),
    });

    expect(result.outcome).toBe("replayed");
    expect(result.response?.body).toEqual({ id: "replacement" });
    // NOTE: and it must not touch the replacement's reservation on its way out.
    expect(released).toBe(0);
  });

  test("writes an expiry 24 h ahead of the injected clock", async () => {
    const now = new Date("2026-09-18T12:00:00.000Z");
    await withIdempotency({
      orgId: 1n,
      principalUserId: PRINCIPAL,
      key: "k1",
      requestHash: "h1",
      run,
      now,
    });
    const args = mockIdempotencyCreate.mock.calls[0]?.[0] as {
      data: { expiresAt: Date; principalUserId: bigint; key: string };
    };
    expect(args.data.expiresAt.toISOString()).toBe(
      new Date(now.getTime() + IDEMPOTENCY_TTL_MS).toISOString(),
    );
    expect(IDEMPOTENCY_TTL_MS).toBe(24 * 60 * 60 * 1000);
    // NOTE: scoped to the principal, which is what makes the same key from another user its own
    // request rather than a replay of someone else's.
    expect(args.data.principalUserId).toBe(PRINCIPAL);
    expect(args.data.key).toBe("k1");
  });
});

describe("purgeExpiredIdempotencyKeys", () => {
  test("deletes only rows already past their expiry, by the injected clock", async () => {
    mockIdempotencyDeleteMany.mockResolvedValue({ count: 3 });
    const now = new Date("2026-09-18T12:00:00.000Z");

    const removed = await purgeExpiredIdempotencyKeys(now);

    expect(removed).toBe(3);
    expect(mockIdempotencyDeleteMany).toHaveBeenCalledWith({
      where: { expiresAt: { lt: now } },
    });
  });
});

// NOTE: the shape Prisma raises for a unique violation, which is how a second request with the
// same key is detected: the insert is the lock.
function uniqueViolation() {
  return Object.assign(new Error("Unique constraint failed"), {
    code: "P2002",
    meta: { target: ["principal_user_id", "key"] },
  });
}
