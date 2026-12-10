import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  GoogleAccountBlockedError,
  upsertGoogleUser,
} from "@/api/features/auth/google.service";
import {
  completeSetup,
  initSetupState,
  isSetupRequired,
} from "@/api/features/auth/setup.service";
import { bearerChallenge } from "@/api/lib/auth";
import config from "@/config";
import {
  describeIntegration,
  prisma,
  waitFor,
} from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";

const CHALLENGE = bearerChallenge();
const TOKEN_RE = /^fzp_[A-Za-z0-9_-]{43}$/;

describeIntegration(
  "principals, API keys and Bearer auth through the real app",
  () => {
    test("creates a key by cookie for the person's default agent, authenticates by Bearer as the agent, and revoking the key turns the same call into a 401", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
        name: "Admin",
      });
      const cookie = await sessionCookieFor(admin);
      const agent = await defaultAgentOf(admin.id);

      // NOTE: fazer-ai/projects#80. A person has no key of their own: the old personal route is
      // gone, and a key is minted for one of their agents.
      const personal = await json(
        "/api/v1/me/api-keys",
        "POST",
        { name: "laptop", scopes: ["read", "write"] },
        withCookie(cookie),
      );
      expect(personal.status).toBe(404);

      const created = await json(
        `/api/v1/agents/${agent.id}/api-keys`,
        "POST",
        { name: "laptop", scopes: ["read", "write"] },
        withCookie(cookie),
      );
      expect(created.status).toBe(201);
      expect(created.headers.get("cache-control")).toBe("no-store");
      const key = (await created.json()) as {
        id: string;
        prefix: string;
        token: string;
      };
      expect(key.token).toMatch(TOKEN_RE);
      expect(key.prefix).toBe(key.token.slice(0, 12));

      // NOTE: the list never carries the token, and neither does the row.
      const listed = await api(`/api/v1/agents/${agent.id}/api-keys`, {
        headers: withCookie(cookie),
      });
      expect(listed.status).toBe(200);
      const listBody = await listed.text();
      expect(listBody).not.toContain(key.token);
      const list = JSON.parse(listBody) as {
        data: Array<Record<string, unknown>>;
      };
      expect(list.data).toHaveLength(1);
      expect(list.data[0]).toMatchObject({
        id: key.id,
        name: "laptop",
        prefix: key.prefix,
        scopes: ["read", "write"],
      });
      expect(list.data[0]).not.toHaveProperty("token");
      // NOTE: the person's own list is empty: the key is the agent's.
      const own = (await (
        await api("/api/v1/me/api-keys", { headers: withCookie(cookie) })
      ).json()) as { data: unknown[] };
      expect(own.data).toEqual([]);

      const row = await prisma.apiKey.findUniqueOrThrow({
        where: { id: BigInt(key.id) },
      });
      expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.tokenHash).toBe(
        createHash("sha256").update(key.token).digest("hex"),
      );
      expect(
        JSON.stringify(row, (_, v) =>
          typeof v === "bigint" ? v.toString() : v,
        ),
      ).not.toContain(key.token);
      expect(row.userId).toBe(agent.id);
      expect(row.createdByUserId).toBe(admin.id);

      const firstUse = Date.now();
      const me = await api("/api/v1/me", { headers: withBearer(key.token) });
      expect(me.status).toBe(200);
      const meBody = (await me.json()) as {
        via: string;
        scopes: string[];
        today: string;
        user: Record<string, unknown>;
      };
      expect(meBody.via).toBe("API_KEY");
      expect(meBody.scopes).toEqual(["read", "write"]);
      expect(meBody.user).toEqual({
        id: agent.id.toString(),
        handle: "admin-agente",
        name: "Agente de Admin",
        email: null,
        kind: "AGENT",
        role: "USER",
        timezone: "America/Sao_Paulo",
        ownerId: admin.id.toString(),
        avatarUrl: null,
        // NOTE: fazer-ai/projects#337. Whose agent this key acts as, with the owner's picture.
        owner: {
          id: admin.id.toString(),
          handle: "admin",
          name: "Admin",
          avatarUrl: null,
        },
      });
      expect(meBody.today).toBe(
        new Intl.DateTimeFormat("en-CA", {
          timeZone: "America/Sao_Paulo",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date()),
      );
      // NOTE: a key manages no keys, its own list included (fazer-ai/projects#80, decision 6).
      expect(
        (await api("/api/v1/me/api-keys", { headers: withBearer(key.token) }))
          .status,
      ).toBe(403);

      // NOTE: lastUsedAt is written after the response, at most once a minute.
      const stamped = await waitFor(
        async () =>
          (
            await prisma.apiKey.findUniqueOrThrow({
              where: { id: BigInt(key.id) },
            })
          ).lastUsedAt,
        "lastUsedAt to be stamped",
      );
      // NOTE: Stamped by this key's first use, not left over from anything earlier: bounded below
      // by when the request went out, not by how long ago it was (a wall-clock budget failed under
      // load, fazer-ai/projects#96).
      expect(stamped.getTime()).toBeGreaterThanOrEqual(firstUse - 1_000);
      await api("/api/v1/me", { headers: withBearer(key.token) });
      await Bun.sleep(50);
      const again = await prisma.apiKey.findUniqueOrThrow({
        where: { id: BigInt(key.id) },
      });
      expect(again.lastUsedAt?.getTime()).toBe(stamped.getTime());

      const revokePath = `/api/v1/agents/${agent.id}/api-keys/${key.id}`;
      const revoked = await api(revokePath, {
        method: "DELETE",
        headers: withCookie(cookie),
      });
      expect(revoked.status).toBe(200);
      const afterRevoke = await api("/api/v1/me", {
        headers: withBearer(key.token),
      });
      expect(afterRevoke.status).toBe(401);
      expect(afterRevoke.headers.get("www-authenticate")).toBe(CHALLENGE);
      const revokedBody = await afterRevoke.text();
      expect(JSON.parse(revokedBody)).toEqual({ error: expect.any(String) });

      const unknown = await api("/api/v1/me", {
        headers: withBearer(`fzp_${"A".repeat(43)}`),
      });
      expect(unknown.status).toBe(401);
      expect(unknown.headers.get("www-authenticate")).toBe(CHALLENGE);
      expect(await unknown.text()).toBe(revokedBody);

      const malformed = await api("/api/v1/me", { headers: withBearer("abc") });
      expect(malformed.status).toBe(401);
      expect(malformed.headers.get("www-authenticate")).toBe(CHALLENGE);

      // NOTE: revoking twice is idempotent: same status, the row stays, revokedAt is not rewritten.
      const first = await prisma.apiKey.findUniqueOrThrow({
        where: { id: BigInt(key.id) },
      });
      expect(first.revokedAt).not.toBeNull();
      await Bun.sleep(5);
      const secondDelete = await api(revokePath, {
        method: "DELETE",
        headers: withCookie(cookie),
      });
      expect(secondDelete.status).toBe(200);
      const second = await prisma.apiKey.findUniqueOrThrow({
        where: { id: BigInt(key.id) },
      });
      expect(second.revokedAt?.getTime()).toBe(first.revokedAt?.getTime());
      expect(await prisma.apiKey.count()).toBe(1);
    });

    test("a read-only key gets 403 on a write route, no key manages keys, and the owner's cookie does", async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana Lima",
      });
      const cookie = await sessionCookieFor(ana);
      const agent = await defaultAgentOf(ana.id);
      const ro = await createKeyByCookie(cookie, {
        name: "ro",
        scopes: ["read"],
      });

      const refusedWrite = await json(
        "/api/v1/me",
        "PATCH",
        { timezone: "UTC" },
        withBearer(ro.token),
      );
      expect(refusedWrite.status).toBe(403);
      expect(await refusedWrite.json()).toEqual({ error: expect.any(String) });

      const listedByKey = await api("/api/v1/me/api-keys", {
        headers: withBearer(ro.token),
      });
      expect(listedByKey.status).toBe(403);

      // NOTE: managing keys is the web session's alone (fazer-ai/projects#80): a key gets 403 on
      // every agent/key management route, whatever its scopes.
      const rw = await createKeyByCookie(cookie, {
        name: "rw",
        scopes: ["read", "write"],
      });
      for (const token of [ro.token, rw.token]) {
        const minted = await json(
          `/api/v1/agents/${agent.id}/api-keys`,
          "POST",
          { name: "x", scopes: ["read"] },
          withBearer(token),
        );
        expect(minted.status).toBe(403);
        expect(
          (await api("/api/v1/agents", { headers: withBearer(token) })).status,
        ).toBe(403);
      }

      const byCookie = await json(
        `/api/v1/agents/${agent.id}/api-keys`,
        "POST",
        { name: "laptop-ana", scopes: ["read", "write"] },
        withCookie(cookie),
      );
      expect(byCookie.status).toBe(201);

      const names = (
        (await (
          await api(`/api/v1/agents/${agent.id}/api-keys`, {
            headers: withCookie(cookie),
          })
        ).json()) as { data: Array<{ name: string }> }
      ).data.map((k) => k.name);
      expect(names.sort()).toEqual(["laptop-ana", "ro", "rw"]);
    });

    test("first-run setup is open while no human exists, and the first administrator comes with exactly one default agent", async () => {
      const originalTokenRequired = config.setupTokenRequired;
      config.setupTokenRequired = false;
      try {
        await initSetupState();
        expect(isSetupRequired()).toBe(true);

        const setup = await upsertGoogleUser({
          sub: "google-admin",
          email: "admin@example.com",
          emailVerified: true,
          name: "Admin Silva",
        });
        expect(setup.role).toBe("ADMIN");
        expect(isSetupRequired()).toBe(false);
        const admin = await prisma.user.findFirstOrThrow({
          where: { email: "admin@example.com" },
        });
        expect(admin.role).toBe("ADMIN");
        expect(admin.kind).toBe("HUMAN");
        const agents = await prisma.user.findMany({ where: { kind: "AGENT" } });
        expect(agents).toHaveLength(1);
        expect(agents[0]).toMatchObject({
          ownerId: admin.id,
          isDefaultAgent: true,
          handle: "admin-agente",
          name: "Agente de Admin",
        });
        expect(await prisma.user.count()).toBe(2);
      } finally {
        config.setupTokenRequired = originalTokenRequired;
        completeSetup();
      }
    });

    test("no key creates agents or mints keys, not even an ADMIN's admin-scoped one; the ADMIN's cookie does", async () => {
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
      const adminKey = await createKeyByCookie(cookie, {
        name: "adm",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });

      const refused = await json(
        `/api/v1/agents/${agent.id}/api-keys`,
        "POST",
        { name: "prod", scopes: ["read", "write"] },
        withBearer(adminKey.token),
      );
      expect(refused.status).toBe(403);
      const refusedAgent = await json(
        "/api/v1/agents",
        "POST",
        { handle: "spawned-bot", name: "Spawned" },
        withBearer(adminKey.token),
      );
      expect(refusedAgent.status).toBe(403);
      const refusedPatch = await json(
        `/api/v1/agents/${agent.id}`,
        "PATCH",
        { name: "hack" },
        withBearer(adminKey.token),
      );
      expect(refusedPatch.status).toBe(403);
      expect(
        await prisma.apiKey.count({ where: { userId: BigInt(agent.id) } }),
      ).toBe(0);
      expect(
        await prisma.user.count({ where: { handle: "spawned-bot" } }),
      ).toBe(0);

      // NOTE: the same key still does what its scope allows elsewhere: it reads as an admin.
      const me = (await (
        await api("/api/v1/me", { headers: withBearer(adminKey.token) })
      ).json()) as { scopes: string[] };
      expect(me.scopes).toEqual(["read", "write", "admin"]);
      const byCookie = await json(
        `/api/v1/agents/${agent.id}/api-keys`,
        "POST",
        { name: "prod", scopes: ["read", "write"] },
        withCookie(cookie),
      );
      expect(byCookie.status).toBe(201);
    });

    test("a USER cannot mint an admin key, and an admin key needs an expiry of at most 7 days", async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
      });
      const anaAgent = await defaultAgentOf(ana.id);
      const cookie = await sessionCookieFor(ana);
      const soon = new Date(Date.now() + 3600_000).toISOString();
      const escalated = await json(
        `/api/v1/agents/${anaAgent.id}/api-keys`,
        "POST",
        {
          name: "adm-ana",
          scopes: ["read", "write", "admin"],
          expiresAt: soon,
        },
        withCookie(cookie),
      );
      expect(escalated.status).toBe(403);
      expect(await prisma.apiKey.count()).toBe(0);

      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const adminAgent = await defaultAgentOf(admin.id);
      const adminCookie = await sessionCookieFor(admin);
      const mint = (body: Record<string, unknown>) =>
        json(
          `/api/v1/agents/${adminAgent.id}/api-keys`,
          "POST",
          { name: "adm", ...body },
          withCookie(adminCookie),
        );
      expect((await mint({ scopes: ["admin"] })).status).toBe(422);
      expect(
        (
          await mint({
            scopes: ["read", "admin"],
            expiresAt: new Date(Date.now() + 8 * 24 * 3600_000).toISOString(),
          })
        ).status,
      ).toBe(422);
      expect(await prisma.apiKey.count()).toBe(0);
      const ok = await mint({ scopes: ["read", "admin"], expiresAt: soon });
      expect(ok.status).toBe(201);
      // NOTE: a read/write key of the same admin may still have no expiry at all.
      expect((await mint({ scopes: ["read", "write"] })).status).toBe(201);
    });

    test("a person creates an agent, its key authenticates as the agent, and /people finds it with its owner", async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana Lima",
      });
      const cookie = await sessionCookieFor(ana);

      const created = await json(
        "/api/v1/agents",
        "POST",
        { handle: "ops-bot", name: "Ops" },
        withCookie(cookie),
      );
      expect(created.status).toBe(201);
      const agent = (await created.json()) as {
        id: string;
        handle: string;
        name: string;
        kind: string;
        timezone: string;
        ownerId: string;
        isDefault: boolean;
      };
      expect(agent).toMatchObject({
        handle: "ops-bot",
        name: "Ops",
        kind: "AGENT",
        timezone: "America/Sao_Paulo",
        ownerId: ana.id.toString(),
        isDefault: false,
      });

      const row = await prisma.user.findUniqueOrThrow({
        where: { id: BigInt(agent.id) },
      });
      expect(row.kind).toBe("AGENT");
      expect(row.ownerId).toBe(ana.id);
      expect(row.email).toBeNull();
      expect(row.passwordHash).toBeNull();
      expect(row.googleId).toBeNull();

      const minted = await json(
        `/api/v1/agents/${agent.id}/api-keys`,
        "POST",
        { name: "prod", scopes: ["read", "write"] },
        withCookie(cookie),
      );
      expect(minted.status).toBe(201);
      expect(minted.headers.get("cache-control")).toBe("no-store");
      const key = (await minted.json()) as { id: string; token: string };
      expect(key.token).toMatch(TOKEN_RE);
      const keyRow = await prisma.apiKey.findUniqueOrThrow({
        where: { id: BigInt(key.id) },
      });
      expect(keyRow.userId).toBe(BigInt(agent.id));
      expect(keyRow.createdByUserId).toBe(ana.id);

      const me = await api("/api/v1/me", { headers: withBearer(key.token) });
      expect(me.status).toBe(200);
      const meBody = (await me.json()) as {
        via: string;
        scopes: string[];
        user: { handle: string; kind: string; email: string | null };
      };
      expect(meBody.via).toBe("API_KEY");
      expect(meBody.scopes).toEqual(["read", "write"]);
      expect(meBody.user).toMatchObject({
        handle: "ops-bot",
        kind: "AGENT",
        email: null,
        ownerId: ana.id.toString(),
      });

      const people = await api("/api/v1/people?q=ops", {
        headers: withCookie(cookie),
      });
      expect(people.status).toBe(200);
      const peopleBody = (await people.json()) as {
        data: Array<{ handle: string; kind: string }>;
      };
      expect(peopleBody.data).toContainEqual(
        expect.objectContaining({
          handle: "ops-bot",
          kind: "AGENT",
          owner: {
            id: ana.id.toString(),
            handle: "ana",
            name: "Ana Lima",
            avatarUrl: null,
          },
        }),
      );

      // NOTE: the owner's key management for the agent: list without tokens, revoke, revoke again.
      const listed = (await (
        await api(`/api/v1/agents/${agent.id}/api-keys`, {
          headers: withCookie(cookie),
        })
      ).json()) as { data: Array<Record<string, unknown>> };
      expect(listed.data).toHaveLength(1);
      expect(listed.data[0]).not.toHaveProperty("token");
      const del = await api(`/api/v1/agents/${agent.id}/api-keys/${key.id}`, {
        method: "DELETE",
        headers: withCookie(cookie),
      });
      expect(del.status).toBe(200);
      expect(
        (await api("/api/v1/me", { headers: withBearer(key.token) })).status,
      ).toBe(401);
      const delAgain = await api(
        `/api/v1/agents/${agent.id}/api-keys/${key.id}`,
        { method: "DELETE", headers: withCookie(cookie) },
      );
      expect(delAgain.status).toBe(200);

      // NOTE: the owner's list: the default agent first, then the others by handle.
      const agents = (await (
        await api("/api/v1/agents", { headers: withCookie(cookie) })
      ).json()) as {
        data: Array<{ id: string; handle: string; isDefault: boolean }>;
      };
      expect(agents.data.map((a) => [a.handle, a.isDefault])).toEqual([
        ["ana-agente", true],
        ["ops-bot", false],
      ]);
    });

    test("a non-admin gets 403 on the admin oversight, no key reaches it, and nobody touches another person's agents", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const adminCookie = await sessionCookieFor(admin);
      const agentRes = await json(
        "/api/v1/agents",
        "POST",
        { handle: "ops-bot", name: "Ops" },
        withCookie(adminCookie),
      );
      const agent = (await agentRes.json()) as { id: string };
      const adminAgentKey = await createKeyByCookie(
        adminCookie,
        { name: "ops", scopes: ["read"] },
        agent.id,
      );

      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
      });
      const anaCookie = await sessionCookieFor(ana);
      const anaKey = await createKeyByCookie(anaCookie, {
        name: "rw",
        scopes: ["read", "write"],
      });

      const forbidden = [
        api("/api/v1/admin/agents", { headers: withCookie(anaCookie) }),
        api("/api/v1/admin/agents", { headers: withBearer(anaKey.token) }),
        api(`/api/v1/admin/api-keys/${adminAgentKey.id}`, {
          method: "DELETE",
          headers: withCookie(anaCookie),
        }),
        api(`/api/v1/admin/api-keys/${adminAgentKey.id}`, {
          method: "DELETE",
          headers: withBearer(anaKey.token),
        }),
      ];
      for (const res of await Promise.all(forbidden)) {
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: expect.any(String) });
      }
      // NOTE: the old admin creation routes no longer exist, for anyone.
      for (const cookie of [anaCookie, adminCookie]) {
        expect(
          (
            await json(
              "/api/v1/admin/agents",
              "POST",
              { handle: "ana-bot", name: "x" },
              withCookie(cookie),
            )
          ).status,
        ).toBe(404);
      }
      // NOTE: someone else's agent is a 404 on every owner route, the same as an unknown id.
      const isolation = [
        json(
          `/api/v1/agents/${agent.id}`,
          "PATCH",
          { name: "hack", deactivated: true },
          withCookie(anaCookie),
        ),
        api(`/api/v1/agents/${agent.id}/api-keys`, {
          headers: withCookie(anaCookie),
        }),
        json(
          `/api/v1/agents/${agent.id}/api-keys`,
          "POST",
          { name: "stolen", scopes: ["read"] },
          withCookie(anaCookie),
        ),
        api(`/api/v1/agents/${agent.id}/api-keys/${adminAgentKey.id}`, {
          method: "DELETE",
          headers: withCookie(anaCookie),
        }),
      ];
      for (const res of await Promise.all(isolation)) {
        expect(res.status).toBe(404);
      }
      const anaList = (await (
        await api("/api/v1/agents", { headers: withCookie(anaCookie) })
      ).json()) as { data: Array<{ handle: string }> };
      expect(anaList.data.map((a) => a.handle)).toEqual(["ana-agente"]);
      expect(await prisma.user.count({ where: { handle: "ana-bot" } })).toBe(0);
      const agentRow = await prisma.user.findUniqueOrThrow({
        where: { id: BigInt(agent.id) },
      });
      expect(agentRow.name).toBe("Ops");
      expect(agentRow.deactivatedAt).toBeNull();
      expect(
        await prisma.apiKey.count({ where: { userId: BigInt(agent.id) } }),
      ).toBe(1);
      expect(
        (await api("/api/v1/me", { headers: withBearer(adminAgentKey.token) }))
          .status,
      ).toBe(200);

      // NOTE: an ADMIN's key reaches an admin-scoped route only when it declares the scope.
      const rw = await createKeyByCookie(adminCookie, {
        name: "rw",
        scopes: ["read", "write"],
      });
      const full = await createKeyByCookie(adminCookie, {
        name: "full",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      // NOTE: read from `/me`, since the job queue that used to probe it is the operator's
      // since fazer-ai/projects#646, never a key's.
      const scopesOf = async (token: string) =>
        (
          (await (
            await api("/api/v1/me", { headers: withBearer(token) })
          ).json()) as { scopes: string[] }
        ).scopes;
      expect(await scopesOf(rw.token)).toEqual(["read", "write"]);
      expect(await scopesOf(full.token)).toEqual(["read", "write", "admin"]);
    });

    test("handles are unique regardless of case (409) and validated (422); the format is enforced by the database too", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const cookie = await sessionCookieFor(admin);
      const create = (handle: string) =>
        json(
          "/api/v1/agents",
          "POST",
          { handle, name: "G" },
          withCookie(cookie),
        );

      expect((await create("gabriel")).status).toBe(201);
      const dup = await create("Gabriel");
      expect(dup.status).toBe(409);
      expect(await dup.json()).toEqual({ error: expect.any(String) });
      expect((await create("ADMIN")).status).toBe(409);
      // NOTE: the default agent's handle is taken like any other.
      expect((await create("Admin-Agente")).status).toBe(409);

      for (const bad of [
        "_ops",
        "a",
        "ops bot",
        "ops@bot",
        "ção",
        "a".repeat(33),
      ]) {
        const res = await create(bad);
        expect(`${bad}: ${res.status}`).toBe(`${bad}: 422`);
      }
      // NOTE: the default agent and gabriel.
      expect(await prisma.user.count({ where: { kind: "AGENT" } })).toBe(2);

      // NOTE: the database refuses a mixed-case spelling outright (format CHECK) and the exact
      // duplicate through the unique index, so the API's 409 is not the only line of defence.
      const rawMixed = await prisma.user
        .create({
          data: { handle: "GABRIEL", kind: "AGENT", ownerId: admin.id },
        })
        .then(
          () => null,
          (error: unknown) => error as { message: string },
        );
      expect(rawMixed?.message).toContain("users_handle_format_check");
      const rawDuplicate = await prisma.user
        .create({
          data: { handle: "gabriel", kind: "AGENT", ownerId: admin.id },
        })
        .then(
          () => null,
          (error: unknown) => error as { code?: string },
        );
      expect(rawDuplicate?.code).toBe("P2002");
    });

    test("deactivating an agent turns every key into a 401 without touching the keys; reactivating restores them", async () => {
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
      const mint = async (name: string) =>
        (await (
          await json(
            `/api/v1/agents/${agent.id}/api-keys`,
            "POST",
            { name, scopes: ["read"] },
            withCookie(cookie),
          )
        ).json()) as { token: string };
      const prod = await mint("prod");
      const prod3 = await mint("prod-3");
      expect(
        (await api("/api/v1/me", { headers: withBearer(prod.token) })).status,
      ).toBe(200);

      const off = await json(
        `/api/v1/agents/${agent.id}`,
        "PATCH",
        { deactivated: true },
        withCookie(cookie),
      );
      expect(off.status).toBe(200);
      for (const token of [prod.token, prod3.token]) {
        const res = await api("/api/v1/me", { headers: withBearer(token) });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe(CHALLENGE);
      }
      const keys = await prisma.apiKey.findMany({
        where: { userId: BigInt(agent.id) },
      });
      expect(keys).toHaveLength(2);
      expect(keys.every((k) => k.revokedAt === null)).toBe(true);
      expect(
        (
          await prisma.user.findUniqueOrThrow({
            where: { id: BigInt(agent.id) },
          })
        ).deactivatedAt,
      ).not.toBeNull();

      const people = (await (
        await api("/api/v1/people?q=ops-bot", { headers: withCookie(cookie) })
      ).json()) as { data: Array<{ handle: string }> };
      expect(people.data.some((p) => p.handle === "ops-bot")).toBe(false);

      const on = await json(
        `/api/v1/agents/${agent.id}`,
        "PATCH",
        { deactivated: false },
        withCookie(cookie),
      );
      expect(on.status).toBe(200);
      const back = await api("/api/v1/me", { headers: withBearer(prod.token) });
      expect(back.status).toBe(200);
      expect(
        ((await back.json()) as { user: { handle: string } }).user.handle,
      ).toBe("ops-bot");

      // NOTE: deactivating the OWNER (fazer-ai/projects#80) turns every key of every one of their
      // agents into a 401 on the next call, without touching the agents or the keys.
      await prisma.user.update({
        where: { id: admin.id },
        data: { deactivatedAt: new Date() },
      });
      for (const token of [prod.token, prod3.token]) {
        expect(
          (await api("/api/v1/me", { headers: withBearer(token) })).status,
        ).toBe(401);
      }
      expect(
        (
          await prisma.user.findUniqueOrThrow({
            where: { id: BigInt(agent.id) },
          })
        ).deactivatedAt,
      ).toBeNull();
      await prisma.user.update({
        where: { id: admin.id },
        data: { deactivatedAt: null },
      });
      expect(
        (await api("/api/v1/me", { headers: withBearer(prod.token) })).status,
      ).toBe(200);
    });

    test("Google sign-in refuses an AGENT row and a deactivated user", async () => {
      await createHuman({
        email: "bot-login@example.com",
        handle: "bot-login",
      });
      await createHuman({ email: "off@example.com", handle: "off" });
      completeSetup();
      const signIn = (sub: string, email: string) =>
        upsertGoogleUser({ sub, email, emailVerified: true, name: null }).then(
          (user) => ({ ok: true as const, user }),
          (error: unknown) => ({ ok: false as const, error }),
        );

      expect((await signIn("google-off", "off@example.com")).ok).toBe(true);

      // NOTE: raw updates: the API never turns a human into an agent, but the guard must hold anyway.
      // An agent may hold no credential at all (users_agent_has_no_credentials_check), so the email
      // is the only thing left to resolve it by.
      const offRow = await prisma.user.findFirstOrThrow({
        where: { email: "off@example.com" },
      });
      await prisma.$executeRaw`UPDATE users SET kind = 'AGENT', password_hash = NULL, google_id = NULL, owner_id = ${offRow.id} WHERE email = 'bot-login@example.com'`;
      await prisma.$executeRaw`UPDATE users SET deactivated_at = now() WHERE email = 'off@example.com'`;

      const asAgent = await signIn("google-bot", "bot-login@example.com");
      expect(asAgent.ok || asAgent.error).toBeInstanceOf(
        GoogleAccountBlockedError,
      );
      const deactivated = await signIn("google-off", "off@example.com");
      expect(deactivated.ok || deactivated.error).toBeInstanceOf(
        GoogleAccountBlockedError,
      );
      const agentRow = await prisma.user.findFirstOrThrow({
        where: { email: "bot-login@example.com" },
      });
      expect(agentRow.googleId).toBeNull();
    });

    test("a key with expiresAt stops authenticating when it expires, without being revoked", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const cookie = await sessionCookieFor(admin);
      const expiresAt = new Date(Date.now() + 1_000);
      const key = await createKeyByCookie(cookie, {
        name: "curta",
        scopes: ["read"],
        expiresAt: expiresAt.toISOString(),
      });
      expect(
        (await api("/api/v1/me", { headers: withBearer(key.token) })).status,
      ).toBe(200);
      await Bun.sleep(1_100);
      const expired = await api("/api/v1/me", {
        headers: withBearer(key.token),
      });
      expect(expired.status).toBe(401);
      expect(expired.headers.get("www-authenticate")).toBe(CHALLENGE);
      const row = await prisma.apiKey.findUniqueOrThrow({
        where: { id: BigInt(key.id) },
      });
      expect(row.revokedAt).toBeNull();
      expect(row.expiresAt?.getTime()).toBe(expiresAt.getTime());
    });

    test("key creation validates name, scopes and expiresAt", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const cookie = await sessionCookieFor(admin);
      const agent = await defaultAgentOf(admin.id);
      const path = `/api/v1/agents/${agent.id}/api-keys`;
      const bodies: unknown[] = [
        { name: "x", scopes: [] },
        { name: "x", scopes: ["root"] },
        { scopes: ["read"] },
        { name: "x", scopes: ["read"], expiresAt: "ontem" },
        {
          name: "x",
          scopes: ["read"],
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        },
        // NOTE: an admin key without an expiry, and one past 7 days (fazer-ai/projects#80).
        { name: "x", scopes: ["admin"] },
        {
          name: "x",
          scopes: ["read", "admin"],
          expiresAt: new Date(
            Date.now() + 7 * 24 * 3600_000 + 60_000,
          ).toISOString(),
        },
      ];
      for (const body of bodies) {
        const res = await json(path, "POST", body, withCookie(cookie));
        expect(`${JSON.stringify(body)}: ${res.status}`).toBe(
          `${JSON.stringify(body)}: 422`,
        );
        expect(await res.text()).not.toContain("fzp_");
      }
      const notJson = await api(path, {
        method: "POST",
        headers: withCookie(cookie, { "content-type": "application/json" }),
        body: "not json",
      });
      expect([400, 422]).toContain(notJson.status);
      expect(await prisma.apiKey.count()).toBe(0);
    });

    test("/people searches name, email and handle without case, paginates, and omits the deactivated", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana Lima",
      });
      await prisma.user.create({
        data: {
          handle: "ops-bot",
          name: "Ops",
          kind: "AGENT",
          ownerId: ana.id,
        },
      });
      await prisma.user.create({
        data: {
          handle: "gone",
          name: "Gone",
          kind: "AGENT",
          ownerId: ana.id,
          deactivatedAt: new Date(),
        },
      });
      const anaKey = await createKeyByCookie(await sessionCookieFor(ana), {
        name: "ro",
        scopes: ["read"],
      });
      const get = async (query: string) =>
        (await (
          await api(`/api/v1/people${query}`, {
            headers: withBearer(anaKey.token),
          })
        ).json()) as {
          data: Array<Record<string, unknown>>;
          total: number;
          limit: number;
          offset: number;
        };

      // NOTE: the two people, their default agents and ops-bot; `gone` is deactivated.
      const all = await get("");
      expect(all.total).toBe(5);
      expect(all.data).toHaveLength(5);
      expect(all.limit).toBe(50);
      expect(all.offset).toBe(0);
      // NOTE: integers only: `1.5` used to pass `t.Numeric` and come back echoed as `limit: 1`.
      for (const query of ["?limit=1.5", "?offset=0.5"]) {
        const res = await api(`/api/v1/people${query}`, {
          headers: withBearer(anaKey.token),
        });
        expect(`${query}: ${res.status}`).toBe(`${query}: 422`);
      }
      expect(all.data.map((p) => p.handle).sort()).toEqual([
        "admin",
        "admin-agente",
        "ana",
        "ana-agente",
        "ops-bot",
      ]);
      for (const person of all.data) {
        expect(Object.keys(person).sort()).toEqual([
          "avatarUrl",
          "email",
          "handle",
          "id",
          "kind",
          "name",
          "owner",
        ]);
      }
      // NOTE: an agent says whose it is; a human has no owner.
      const byHandle = new Map(all.data.map((p) => [p.handle, p]));
      expect(byHandle.get("ops-bot")?.owner).toEqual({
        id: ana.id.toString(),
        handle: "ana",
        name: "Ana Lima",
        avatarUrl: null,
      });
      expect(byHandle.get("ana")?.owner).toBeNull();
      expect((await get("?q=OPS")).data.map((p) => p.handle)).toEqual([
        "ops-bot",
      ]);
      expect((await get("?q=ana@")).data.map((p) => p.handle)).toEqual(["ana"]);
      expect((await get("?q=Lima")).data.map((p) => p.handle)).toEqual(["ana"]);
      const page = await get("?limit=1&offset=0");
      expect(page.data).toHaveLength(1);
      expect(page.total).toBe(5);
      const past = await get("?limit=1&offset=5");
      expect(past.data).toEqual([]);
      expect(past.total).toBe(5);
      expect(admin.id).toBeDefined();
    });

    test("another user's key, a human id on agent routes and unknown ids are refused", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const adminCookie = await sessionCookieFor(admin);
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
      });
      const anaCookie = await sessionCookieFor(ana);
      const rw = await createKeyByCookie(adminCookie, {
        name: "rw",
        scopes: ["read", "write"],
      });

      const stolen = await api(`/api/v1/me/api-keys/${rw.id}`, {
        method: "DELETE",
        headers: withCookie(anaCookie),
      });
      expect(stolen.status).toBe(404);
      expect(
        (await api("/api/v1/me", { headers: withBearer(rw.token) })).status,
      ).toBe(200);

      // NOTE: someone else's key through the owner route of one's own agent is a 404 too.
      const anaAgent = await defaultAgentOf(ana.id);
      const viaOwnAgent = await api(
        `/api/v1/agents/${anaAgent.id}/api-keys/${rw.id}`,
        { method: "DELETE", headers: withCookie(anaCookie) },
      );
      expect(viaOwnAgent.status).toBe(404);
      expect(
        (await api("/api/v1/me", { headers: withBearer(rw.token) })).status,
      ).toBe(200);

      const humanKey = await json(
        `/api/v1/agents/${admin.id}/api-keys`,
        "POST",
        { name: "x", scopes: ["read"] },
        withCookie(adminCookie),
      );
      expect(humanKey.status).toBe(404);
      expect(
        await prisma.apiKey.count({ where: { userId: admin.id, name: "x" } }),
      ).toBe(0);

      const humanPatch = await json(
        `/api/v1/agents/${admin.id}`,
        "PATCH",
        { deactivated: true },
        withCookie(adminCookie),
      );
      expect(humanPatch.status).toBe(404);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: admin.id } }))
          .deactivatedAt,
      ).toBeNull();

      expect(
        (
          await json(
            "/api/v1/agents/999999999",
            "PATCH",
            { name: "x" },
            withCookie(adminCookie),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await api("/api/v1/agents/999999999/api-keys", {
            headers: withCookie(adminCookie),
          })
        ).status,
      ).toBe(404);
    });

    // REGRESSION: `^[0-9]{1,19}$` admits values past PostgreSQL's signed-bigint ceiling, `BigInt()`
    // parses them, and the database is what refuses the query, so a client mistake came back as a
    // 500. Every id in a path goes through `parseId` now, making an impossible id a 404 like any
    // other unknown one, and the routes that write must not have written anything on the way.
    // Runs for BOTH a 19-digit overflow and a 20-digit one: an id out of range is out of range
    // regardless of how many digits it took to say so, and a schema shape ceiling tied to the
    // bigint's own digit width would have let the 20-digit case slip through as a 422 instead
    // (see the class fix in `src/shared/ids.ts`'s `ID_PATTERN`).
    for (const overflow of [
      "9999999999999999999", // 19 nines, one past the signed-bigint ceiling
      "99999999999999999999", // 20 nines, one digit past what the OLD pattern even admitted
    ]) {
      test(`an id past the signed-bigint ceiling (${overflow.length} digits) is a 404 everywhere, never a 500 or a 422`, async () => {
        const admin = await createHuman({
          email: `admin-${overflow.length}@example.com`,
          handle: `admin${overflow.length}`,
          role: "ADMIN",
        });
        const cookie = await sessionCookieFor(admin);
        const key = await createKeyByCookie(cookie, {
          name: "rw",
          scopes: ["read", "write"],
        });
        const agent = (await (
          await json(
            "/api/v1/agents",
            "POST",
            { handle: `ops-bot-${overflow.length}`, name: "Ops" },
            withCookie(cookie),
          )
        ).json()) as { id: string };

        const attempts: Array<[string, Promise<Response>]> = [
          [
            "DELETE /me/api-keys/:id",
            api(`/api/v1/me/api-keys/${overflow}`, {
              method: "DELETE",
              headers: withCookie(cookie),
            }),
          ],
          [
            "PATCH /agents/:id",
            json(
              `/api/v1/agents/${overflow}`,
              "PATCH",
              { name: "x" },
              withCookie(cookie),
            ),
          ],
          [
            "GET /agents/:id/api-keys",
            api(`/api/v1/agents/${overflow}/api-keys`, {
              headers: withCookie(cookie),
            }),
          ],
          [
            "POST /agents/:id/api-keys",
            json(
              `/api/v1/agents/${overflow}/api-keys`,
              "POST",
              { name: "x", scopes: ["read"] },
              withCookie(cookie),
            ),
          ],
          [
            "DELETE /agents/:id/api-keys/:keyId",
            api(`/api/v1/agents/${agent.id}/api-keys/${overflow}`, {
              method: "DELETE",
              headers: withCookie(cookie),
            }),
          ],
          [
            "DELETE /admin/api-keys/:keyId",
            api(`/api/v1/admin/api-keys/${overflow}`, {
              method: "DELETE",
              headers: withCookie(cookie),
            }),
          ],
          [
            "PATCH /admin/users/:id/role",
            json(
              `/api/admin/users/${overflow}/role`,
              "PATCH",
              { role: "ADMIN" },
              withCookie(cookie),
            ),
          ],
        ];
        for (const [label, pending] of attempts) {
          const res = await pending;
          expect(`${label}: ${res.status}`).toBe(`${label}: 404`);
          expect(await res.json()).toEqual({ error: expect.any(String) });
        }
        expect(await prisma.apiKey.count()).toBe(1);
        expect(
          (await api("/api/v1/me", { headers: withBearer(key.token) })).status,
        ).toBe(200);
        expect(
          (
            await prisma.user.findUniqueOrThrow({
              where: { id: BigInt(agent.id) },
            })
          ).name,
        ).toBe("Ops");
      });
    }

    // REGRESSION: `uniqueHandleFor` reads and the insert writes with no lock in between, so two
    // signups whose emails share a local part both derived the same handle and the loser died on
    // the unique index as a 500. The index is the authority; the service retries against it.
    test("concurrent Google signups with the same email local part all get a handle", async () => {
      const originalSignupEnabled = config.signupEnabled;
      config.signupEnabled = true;
      try {
        await createHuman({
          email: "admin@example.com",
          handle: "admin",
          role: "ADMIN",
        });
        completeSetup();

        const emails = [
          "ana@one.example.com",
          "ana@two.example.com",
          "ana@three.example.com",
        ];
        const results = await Promise.allSettled(
          emails.map((email, i) =>
            upsertGoogleUser({
              sub: `google-ana-${i}`,
              email,
              emailVerified: true,
              name: null,
            }),
          ),
        );
        for (const [i, result] of results.entries()) {
          expect(`${emails[i]}: ${result.status}`).toBe(
            `${emails[i]}: fulfilled`,
          );
        }

        const created = await prisma.user.findMany({
          where: { email: { in: emails } },
          select: { handle: true },
        });
        expect(created).toHaveLength(3);
        const handles = created.map((u) => u.handle);
        expect(new Set(handles).size).toBe(3);
        for (const handle of handles) {
          expect(`${handle}: ${/^ana([._-]?[0-9]+)?$/.test(handle)}`).toBe(
            `${handle}: true`,
          );
        }
      } finally {
        config.signupEnabled = originalSignupEnabled;
      }
    });

    // REGRESSION: Prisma's `{ equals, mode: "insensitive" }` compiles to ILIKE with no escaping, so
    // `_` and `%` in a handle or an email were LIKE wildcards. Minting for `ops_bot` issued a
    // credential for the existing `ops-bot`, and the Google path resolves an account BY EMAIL and
    // links an identity to it, so a wildcard address would have attached to someone else's row.
    test("a handle or email containing LIKE wildcards never matches another account", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const cookie = await sessionCookieFor(admin);
      const created = (await (
        await json(
          "/api/v1/agents",
          "POST",
          { handle: "ops-bot", name: "Ops" },
          withCookie(cookie),
        )
      ).json()) as { id: string };

      // A wildcard spelling of an existing handle is a NEW agent, not the existing one.
      for (const handle of ["ops_bot", "ops.bot"]) {
        const res = await json(
          "/api/v1/agents",
          "POST",
          { handle, name: "Impostor" },
          withCookie(cookie),
        );
        expect(`${handle}: ${res.status}`).toBe(`${handle}: 201`);
        const body = (await res.json()) as { id: string; handle: string };
        expect(body.handle).toBe(handle);
        expect(body.id).not.toBe(created.id);
      }
      // NOTE: the three, plus the admin's default agent.
      expect(await prisma.user.count({ where: { kind: "AGENT" } })).toBe(4);

      // An email that is a wildcard spelling of an existing one is a different address: it does
      // not read as "already in use", and the account it creates is its own.
      const wildcardEmail = "adm_n@example.com";
      await createHuman({ email: wildcardEmail, handle: "wild" });
      const resolved = await prisma.user.findFirstOrThrow({
        where: { email: wildcardEmail },
      });
      expect(resolved.handle).toBe("wild");
      expect(resolved.id).not.toBe(admin.id);

      // And the Google sign-in resolves each address to its own row, not to whichever one ILIKE hit
      // first: the wildcard address links to itself and the admin row stays unlinked.
      completeSetup();
      const signedIn = await upsertGoogleUser({
        sub: "google-wild",
        email: wildcardEmail,
        emailVerified: true,
        name: null,
      });
      expect(signedIn.id).toBe(resolved.id);
      expect(
        (await prisma.user.findUniqueOrThrow({ where: { id: admin.id } }))
          .googleId,
      ).toBeNull();
    });

    // REGRESSION: `offset` reached Prisma as `skip` unbounded, and anything past the safe integer
    // range made it throw, so caller-controlled pagination answered 500. A `%` in `q` matched
    // every row for the same family of reasons (ILIKE without escaping).
    // NOTE: fazer-ai/projects#211. A list with a people section and an agents section asks for each
    // kind with its own quota.
    test("/people keeps one kind with `kind`, counts only that kind, and refuses another value", async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana Lima",
      });
      await createHuman({ email: "bia@example.com", handle: "bia" });
      await prisma.user.create({
        data: {
          handle: "ana-bot",
          name: "Ana Bot",
          kind: "AGENT",
          ownerId: ana.id,
        },
      });
      const key = await createKeyByCookie(await sessionCookieFor(ana), {
        name: "ro",
        scopes: ["read"],
      });
      const get = async (query: string) => {
        const res = await api(`/api/v1/people${query}`, {
          headers: withBearer(key.token),
        });
        return {
          status: res.status,
          body: (await res.json()) as {
            data: Array<{ handle: string; kind: string }>;
            total: number;
          },
        };
      };

      const humans = await get("?kind=HUMAN");
      expect(humans.body.data.map((p) => p.handle).sort()).toEqual([
        "ana",
        "bia",
      ]);
      expect(humans.body.total).toBe(2);
      const agents = await get("?kind=AGENT&q=ana");
      expect(agents.body.data.map((p) => p.handle).sort()).toEqual([
        "ana-agente",
        "ana-bot",
      ]);
      expect(agents.body.total).toBe(2);
      expect(agents.body.data.every((p) => p.kind === "AGENT")).toBe(true);
      expect((await get("?kind=ROBOT")).status).toBe(422);
      expect((await get("?kind=human")).status).toBe(422);
    });

    test("/people bounds the offset and treats wildcards in the query literally", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const cookie = await sessionCookieFor(admin);
      await prisma.user.create({
        data: {
          handle: "ops-bot",
          name: "Ops",
          kind: "AGENT",
          ownerId: admin.id,
        },
      });

      const overflow = await api(
        "/api/v1/people?offset=100000000000000000000",
        {
          headers: withCookie(cookie),
        },
      );
      expect(overflow.status).toBe(422);
      const negative = await api("/api/v1/people?offset=-1", {
        headers: withCookie(cookie),
      });
      expect(negative.status).toBe(422);
      const tooBigLimit = await api("/api/v1/people?limit=100000", {
        headers: withCookie(cookie),
      });
      expect(tooBigLimit.status).toBe(422);

      const wildcards = (await (
        await api("/api/v1/people?q=%25", { headers: withCookie(cookie) })
      ).json()) as { data: unknown[]; total: number };
      expect(wildcards.total).toBe(0);
      const underscore = (await (
        await api("/api/v1/people?q=ops_bot", { headers: withCookie(cookie) })
      ).json()) as { data: unknown[]; total: number };
      expect(underscore.total).toBe(0);
      const literal = (await (
        await api("/api/v1/people?q=ops-bot", { headers: withCookie(cookie) })
      ).json()) as { data: Array<{ handle: string }>; total: number };
      expect(literal.data.map((p) => p.handle)).toEqual(["ops-bot"]);
    });

    test("GET /me by cookie reports WEB, scopes by role, and today in the user's timezone; the timezone is validated on PATCH", async () => {
      const admin = await createHuman({
        email: "admin@example.com",
        handle: "admin",
        role: "ADMIN",
      });
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
      });
      const adminCookie = await sessionCookieFor(admin);

      const adminMe = (await (
        await api("/api/v1/me", { headers: withCookie(adminCookie) })
      ).json()) as {
        via: string;
        scopes: string[];
        user: { role: string };
      };
      expect(adminMe.via).toBe("WEB");
      expect(adminMe.scopes).toEqual(["read", "write", "admin"]);
      const anaMe = (await (
        await api("/api/v1/me", {
          headers: withCookie(await sessionCookieFor(ana)),
        })
      ).json()) as {
        scopes: string[];
        user: { role: string };
      };
      expect(anaMe.scopes).toEqual(["read", "write"]);
      expect(anaMe.user.role).toBe("USER");
      const anonymous = await api("/api/v1/me");
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toEqual({ error: expect.any(String) });

      const east = (await (
        await json(
          "/api/v1/agents",
          "POST",
          { handle: "tz-east", name: "East", timezone: "Pacific/Kiritimati" },
          withCookie(adminCookie),
        )
      ).json()) as { id: string; timezone: string };
      expect(east.timezone).toBe("Pacific/Kiritimati");
      const eastKey = (await (
        await json(
          `/api/v1/agents/${east.id}/api-keys`,
          "POST",
          { name: "k", scopes: ["read"] },
          withCookie(adminCookie),
        )
      ).json()) as { token: string };
      const eastMe = (await (
        await api("/api/v1/me", { headers: withBearer(eastKey.token) })
      ).json()) as {
        today: string;
        user: { timezone: string };
      };
      const fmt = (tz: string) =>
        new Intl.DateTimeFormat("en-CA", {
          timeZone: tz,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date());
      expect(eastMe.today).toBe(fmt("Pacific/Kiritimati"));
      expect(eastMe.user.timezone).toBe("Pacific/Kiritimati");

      const bad = await json(
        `/api/v1/agents/${east.id}`,
        "PATCH",
        { timezone: "Mars/Olympus" },
        withCookie(adminCookie),
      );
      expect(bad.status).toBe(422);
      const good = await json(
        `/api/v1/agents/${east.id}`,
        "PATCH",
        { timezone: "Europe/Lisbon" },
        withCookie(adminCookie),
      );
      expect(good.status).toBe(200);
      const lisbon = (await (
        await api("/api/v1/me", { headers: withBearer(eastKey.token) })
      ).json()) as {
        today: string;
        user: { timezone: string };
      };
      expect(lisbon.user.timezone).toBe("Europe/Lisbon");
      expect(lisbon.today).toBe(fmt("Europe/Lisbon"));
    });
  },
);
