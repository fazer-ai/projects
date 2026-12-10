import { expect, test } from "bun:test";
import { decryptJson } from "@/api/lib/crypto";
import {
  IDEMPOTENCY_STALE_MS,
  IDEMPOTENCY_TTL_MS,
  requestHashOf,
  withIdempotency,
} from "@/api/lib/idempotency";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";

const KEY_HEADER = "Idempotency-Key";

// NOTE: A person's keys belong to their agents (fazer-ai/projects#80), so the key-minting route
// these tests exercise is the owner's route for their default agent.
async function keysPathOf(ownerId: bigint): Promise<string> {
  return `/api/v1/agents/${(await defaultAgentOf(ownerId)).id}/api-keys`;
}

describeIntegration("idempotent writes through the real app", () => {
  test("the same key and the same body create one key and replay the recorded response", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const body = { name: "laptop", scopes: ["read", "write"] };
    const headers = withCookie(cookie, { [KEY_HEADER]: "abc-123" });

    const first = await json(await keysPathOf(admin.id), "POST", body, headers);
    const second = await json(
      await keysPathOf(admin.id),
      "POST",
      body,
      headers,
    );

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    const a = (await first.json()) as { id: string; token: string };
    const b = (await second.json()) as { id: string; token: string };
    // NOTE: the same token, not just the same id: the caller that retried because it never saw the
    // first response has no other way to learn the secret, and minting a second one would leave a
    // credential nobody knows about.
    expect(b).toEqual(a);
    expect(await prisma.apiKey.count()).toBe(1);
  });

  test("the replay writes no second key and no second activity", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const headers = withCookie(cookie, { [KEY_HEADER]: "abc-123" });
    const body = { name: "laptop", scopes: ["read"] };

    await json(await keysPathOf(admin.id), "POST", body, headers);
    await json(await keysPathOf(admin.id), "POST", body, headers);

    expect(await prisma.apiKey.count()).toBe(1);
    expect(await prisma.activity.count()).toBe(1);
  });

  test("the same key with a different body is refused and creates nothing", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const headers = withCookie(cookie, { [KEY_HEADER]: "abc-123" });

    const first = await json(
      await keysPathOf(admin.id),
      "POST",
      { name: "laptop", scopes: ["read"] },
      headers,
    );
    expect(first.status).toBe(201);

    const conflicting = await json(
      await keysPathOf(admin.id),
      "POST",
      { name: "outro", scopes: ["read"] },
      headers,
    );
    expect(conflicting.status).toBe(422);
    expect(
      ((await conflicting.json()) as { error: string }).error,
    ).toBeTruthy();
    expect(await prisma.apiKey.count()).toBe(1);
  });

  test("the same key from another user is a request of their own", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const body = { name: "laptop", scopes: ["read"] };

    const mine = await json(
      await keysPathOf(admin.id),
      "POST",
      body,
      withCookie(await sessionCookieFor(admin), { [KEY_HEADER]: "shared" }),
    );
    const theirs = await json(
      await keysPathOf(ana.id),
      "POST",
      body,
      withCookie(await sessionCookieFor(ana), { [KEY_HEADER]: "shared" }),
    );

    expect(mine.status).toBe(201);
    expect(theirs.status).toBe(201);
    const a = (await mine.json()) as { token: string };
    const b = (await theirs.json()) as { token: string };
    expect(a.token).not.toBe(b.token);
    expect(await prisma.apiKey.count()).toBe(2);
    // NOTE: scoped by principal, so one caller cannot occupy a key namespace another one uses, and
    // cannot read back someone else's recorded response by guessing their key.
    expect(await prisma.idempotencyKey.count()).toBe(2);
  });

  test("a key of 129 characters is refused before anything runs; 128 works", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const body = { name: "laptop", scopes: ["read"] };

    const tooLong = await json(
      await keysPathOf(admin.id),
      "POST",
      body,
      withCookie(cookie, { [KEY_HEADER]: "x".repeat(129) }),
    );
    expect(tooLong.status).toBe(422);
    // NOTE: the catalogs carried an EMPTY string for this key (the extractor cannot read a
    // template-literal default), so the refusal arrived with no message at all.
    expect(((await tooLong.json()) as { error: string }).error).toContain(
      "128",
    );
    expect(await prisma.apiKey.count()).toBe(0);
    expect(await prisma.idempotencyKey.count()).toBe(0);

    const atTheLimit = await json(
      await keysPathOf(admin.id),
      "POST",
      body,
      withCookie(cookie, { [KEY_HEADER]: "x".repeat(128) }),
    );
    expect(atTheLimit.status).toBe(201);
  });

  test("a key held by a request still in flight answers 409 instead of running twice", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);

    // NOTE: the reservation row is written by the first request and completed only when it
    // finishes; inserting it by hand is the same state, without a race to arrange. The hash is the
    // REAL one for the request below: the same key with a different request is the other refusal
    // (422), and this test is about the one that is genuinely still running.
    const body = { name: "laptop", scopes: ["read"] };
    await prisma.idempotencyKey.create({
      data: {
        orgId: 1n,
        principalUserId: admin.id,
        key: "in-flight",
        requestHash: requestHashOf("POST", await keysPathOf(admin.id), body),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const res = await json(
      await keysPathOf(admin.id),
      "POST",
      body,
      withCookie(cookie, { [KEY_HEADER]: "in-flight" }),
    );

    expect(res.status).toBe(409);
    expect(await prisma.apiKey.count()).toBe(0);
  });

  test("the header also works on POST /agents, where the replay would otherwise be a 409", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const headers = withCookie(cookie, { [KEY_HEADER]: "agent-once" });
    const body = { handle: "idem-bot", name: "Idem" };

    const first = await json("/api/v1/agents", "POST", body, headers);
    const second = await json("/api/v1/agents", "POST", body, headers);

    expect(first.status).toBe(201);
    // NOTE: without idempotency the retry hits the unique handle and answers 409, which tells a
    // caller that lost the first response that somebody else took the name.
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await first.json()).toEqual(await second.json());
    expect(
      await prisma.user.count({ where: { kind: "AGENT", handle: "idem-bot" } }),
    ).toBe(1);
  });

  test("the header also works on POST /agents/:id/api-keys: one key, replayed with the same token", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const agent = (await (
      await json(
        "/api/v1/agents",
        "POST",
        { handle: "ops-bot", name: "Ops" },
        withCookie(cookie),
      )
    ).json()) as { id: string };
    const headers = withCookie(cookie, { [KEY_HEADER]: "agent-key-once" });
    const body = { name: "servidor", scopes: ["read", "write"] };

    const first = await json(
      `/api/v1/agents/${agent.id}/api-keys`,
      "POST",
      body,
      headers,
    );
    const second = await json(
      `/api/v1/agents/${agent.id}/api-keys`,
      "POST",
      body,
      headers,
    );

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    // NOTE: same id AND same token, not just the same status: the caller that retried because it
    // never saw the first response has no other way to learn the secret, and minting a second live
    // credential for the agent is exactly the bug this ledger closes.
    expect(await first.json()).toEqual(await second.json());
    expect(
      await prisma.apiKey.count({ where: { userId: BigInt(agent.id) } }),
    ).toBe(1);
  });

  test("POST /agents/:id/api-keys: the same key with a different body is a 422 and mints nothing", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const agent = (await (
      await json(
        "/api/v1/agents",
        "POST",
        { handle: "ops-bot", name: "Ops" },
        withCookie(cookie),
      )
    ).json()) as { id: string };
    const headers = withCookie(cookie, { [KEY_HEADER]: "agent-key-reused" });

    const first = await json(
      `/api/v1/agents/${agent.id}/api-keys`,
      "POST",
      { name: "servidor", scopes: ["read"] },
      headers,
    );
    expect(first.status).toBe(201);

    const conflicting = await json(
      `/api/v1/agents/${agent.id}/api-keys`,
      "POST",
      { name: "outro", scopes: ["read"] },
      headers,
    );
    expect(conflicting.status).toBe(422);
    expect(
      await prisma.apiKey.count({ where: { userId: BigInt(agent.id) } }),
    ).toBe(1);
  });

  test("POST /agents/:id/api-keys: a key held by a request still in flight answers 409 instead of running twice", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const agent = (await (
      await json(
        "/api/v1/agents",
        "POST",
        { handle: "ops-bot", name: "Ops" },
        withCookie(cookie),
      )
    ).json()) as { id: string };

    // NOTE: same shape as the personal-path test above: the reservation row is what a first request
    // still running looks like, inserted by hand instead of raced.
    const path = `/api/v1/agents/${agent.id}/api-keys`;
    const body = { name: "servidor", scopes: ["read"] };
    await prisma.idempotencyKey.create({
      data: {
        orgId: 1n,
        principalUserId: admin.id,
        key: "agent-key-in-flight",
        requestHash: requestHashOf("POST", path, body),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const res = await json(
      path,
      "POST",
      body,
      withCookie(cookie, { [KEY_HEADER]: "agent-key-in-flight" }),
    );

    expect(res.status).toBe(409);
    expect(
      await prisma.apiKey.count({ where: { userId: BigInt(agent.id) } }),
    ).toBe(0);
  });

  test("the recorded row carries the hash, the response and a 24 h expiry, and never the token in the clear", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const before = Date.now();
    const res = await json(
      await keysPathOf(admin.id),
      "POST",
      { name: "laptop", scopes: ["read"] },
      withCookie(cookie, { [KEY_HEADER]: "abc-123" }),
    );
    const { token } = (await res.json()) as { token: string };

    const rows = await prisma.idempotencyKey.findMany();
    expect(rows).toHaveLength(1);
    const row = rows[0] as {
      principalUserId: bigint;
      key: string;
      requestHash: string;
      responseStatus: number | null;
      responseBody: string | null;
      completedAt: Date | null;
      expiresAt: Date;
    };
    expect(row.principalUserId).toBe(admin.id);
    expect(row.key).toBe("abc-123");
    expect(row.requestHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.responseStatus).toBe(201);
    expect(row.completedAt).toBeInstanceOf(Date);
    const ttlHours = (row.expiresAt.getTime() - before) / 3_600_000;
    expect(ttlHours).toBeGreaterThan(23.9);
    expect(ttlHours).toBeLessThan(24.1);

    // NOTE: the whole row is searched, not just the column: the point is that a token cannot be
    // read out of this table by anyone who gets the database but not ENCRYPTION_KEY.
    const dump = await prisma.$queryRaw<Array<{ row: string }>>`
      SELECT idempotency_keys::text AS row FROM idempotency_keys
    `;
    expect(dump[0]?.row.includes(token)).toBe(false);
    expect(
      decryptJson<{ token: string }>(row.responseBody as string).token,
    ).toBe(token);
  });

  test("a write that does not implement the wrapper is not broken by the header", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const created = await json(
      await keysPathOf(admin.id),
      "POST",
      { name: "laptop", scopes: ["read"] },
      withCookie(cookie),
    );
    const key = (await created.json()) as { id: string };

    const revoked = await api(`${await keysPathOf(admin.id)}/${key.id}`, {
      method: "DELETE",
      headers: withCookie(cookie, { [KEY_HEADER]: "delete-once" }),
    });

    expect(revoked.status).toBe(200);
  });
});

describeIntegration(
  "the ledger and the work it protects commit together",
  () => {
    test("the mutation is rolled back when the recorded response cannot be written", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });

      // NOTE: The reservation is deleted from OUTSIDE the transaction while the work is running, so
      // completing the ledger finds no row of its own at the end. If the two were separate commits,
      // the key would survive with nobody able to retrieve its token: the exact failure the ledger
      // exists to prevent, and the one nothing else in the suite would notice. The worker answers
      // `conflict` (retry, nothing happened) rather than throwing: a vanished reservation is what a
      // takeover looks like from the superseded side, and the answer has to be the same.
      const attempt = await inOrganization(1n, () =>
        withIdempotency({
          orgId: 1n,
          principalUserId: admin.id,
          key: "torn",
          requestHash: "h1",
          run: async (tx) => {
            await tx.apiKey.create({
              data: {
                orgId: 1n,
                userId: admin.id,
                createdByUserId: admin.id,
                name: "torn",
                tokenHash: "a".repeat(64),
                prefix: "fzp_torn0000",
                scopes: ["read"],
              },
            });
            await prisma.idempotencyKey.deleteMany({ where: { key: "torn" } });
            return { status: 201, body: { id: "1" } };
          },
        }),
      );

      expect(attempt.outcome).toBe("conflict");
      expect(await prisma.apiKey.count()).toBe(0);
      expect(await prisma.idempotencyKey.count()).toBe(0);
    });

    test("a retry still replays after the expiresAt of the original request has gone by", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const cookie = await sessionCookieFor(admin);
      // NOTE: Two seconds out, so it is valid on the first call and in the past on the retry. The
      // expiry is a property of the REQUEST, not of the caller, so checking it before the replay
      // would answer 422 to somebody whose key was already created and whose token they never saw.
      const body = {
        name: "expiring",
        scopes: ["read"],
        expiresAt: new Date(Date.now() + 2_000).toISOString(),
      };
      const headers = withCookie(cookie, { [KEY_HEADER]: "expiring-once" });

      const first = await json(
        await keysPathOf(admin.id),
        "POST",
        body,
        headers,
      );
      expect(first.status).toBe(201);

      await Bun.sleep(2_200);
      const retry = await json(
        await keysPathOf(admin.id),
        "POST",
        body,
        headers,
      );

      expect(retry.status).toBe(201);
      expect(retry.headers.get("idempotent-replayed")).toBe("true");
      expect(await retry.json()).toEqual(await first.json());
      expect(await prisma.apiKey.count()).toBe(1);
    });

    test("an abandoned reservation is taken over instead of blocking the write until the TTL", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const hash = requestHashOf("POST", "/api/v1/agents", { name: "x" });
      // NOTE: Incomplete and older than the staleness window: a process that died mid-flight. Without
      // a takeover every retry of that write answers 409 for 24 h.
      await prisma.idempotencyKey.create({
        data: {
          orgId: 1n,
          principalUserId: admin.id,
          key: "abandoned",
          requestHash: hash,
          expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
          createdAt: new Date(Date.now() - IDEMPOTENCY_STALE_MS - 1_000),
        },
      });

      const result = await inOrganization(1n, () =>
        withIdempotency({
          orgId: 1n,
          principalUserId: admin.id,
          key: "abandoned",
          requestHash: hash,
          run: async () => ({ status: 201, body: { id: "1" } }),
        }),
      );

      expect(result.outcome).toBe("executed");

      // NOTE: and a reservation that is merely RECENT is still somebody's request in flight.
      await prisma.idempotencyKey.deleteMany({});
      await prisma.idempotencyKey.create({
        data: {
          orgId: 1n,
          principalUserId: admin.id,
          key: "running",
          requestHash: hash,
          expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS),
        },
      });
      const blocked = await inOrganization(1n, () =>
        withIdempotency({
          orgId: 1n,
          principalUserId: admin.id,
          key: "running",
          requestHash: hash,
          run: async () => ({ status: 201, body: { id: "2" } }),
        }),
      );
      expect(blocked.outcome).toBe("conflict");
    });

    test("a worker superseded while it ran commits nothing and answers what the replacement recorded", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const hash = requestHashOf("POST", "/api/v1/agents", { name: "x" });
      let replacement: { outcome: string } | undefined;

      const stalled = await inOrganization(1n, () =>
        withIdempotency<{ id: string }>({
          orgId: 1n,
          principalUserId: admin.id,
          key: "stalled",
          requestHash: hash,
          run: async (tx) => {
            // NOTE: the stall, compressed: while this worker is inside its transaction, its
            // reservation ages past the staleness window and a retry with the same key takes it
            // over and completes. When this worker then tries to complete, the row it reserved is
            // gone, and completing by KEY would commit the write below and overwrite the retry's
            // recorded response.
            await prisma.idempotencyKey.updateMany({
              where: { principalUserId: admin.id, key: "stalled" },
              data: {
                createdAt: new Date(Date.now() - IDEMPOTENCY_STALE_MS - 1_000),
              },
            });
            replacement = await inOrganization(1n, () =>
              withIdempotency<{ id: string }>({
                orgId: 1n,
                principalUserId: admin.id,
                key: "stalled",
                requestHash: hash,
                run: async () => ({ status: 201, body: { id: "replacement" } }),
              }),
            );
            await tx.user.update({
              where: { id: admin.id },
              data: { name: "written by the superseded worker" },
            });
            return { status: 201, body: { id: "superseded" } };
          },
        }),
      );

      expect(replacement?.outcome).toBe("executed");
      expect(stalled.outcome).toBe("replayed");
      expect(stalled.response?.body).toEqual({ id: "replacement" });
      // NOTE: the superseded worker's write rolled back with its transaction, and the ledger holds
      // exactly one row for the key: the replacement's, with the replacement's response.
      const user = await prisma.user.findUnique({ where: { id: admin.id } });
      expect(user?.name).not.toBe("written by the superseded worker");
      const rows = await prisma.idempotencyKey.findMany({
        where: { key: "stalled" },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.completedAt).not.toBeNull();
      expect(
        decryptJson<{ id: string }>(rows[0]?.responseBody as string),
      ).toEqual({ id: "replacement" });
    });
  },
);
