import { expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";

interface OversightKey {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

interface OversightRow {
  id: string;
  handle: string;
  isDefault: boolean;
  deactivatedAt: string | null;
  owner: { id: string; handle: string; email: string | null; role: string };
  apiKeys: OversightKey[];
}

// NOTE: fazer-ai/projects#80. The admin screen no longer creates agents or keys for anyone: it
// oversees every agent of every person, with its owner and its keys, and can revoke any key.
describeIntegration("GET /api/v1/admin/agents: the admin's oversight", () => {
  test("lists every agent of every owner with its owner and every key, never a token", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const adminCookie = await sessionCookieFor(admin);
    const anaCookie = await sessionCookieFor(ana);
    const createAgent = async (handle: string) => {
      const res = await json(
        "/api/v1/agents",
        "POST",
        { handle, name: handle },
        withCookie(anaCookie),
      );
      expect(res.status).toBe(201);
      return (await res.json()) as { id: string };
    };
    const ops = await createAgent("ops-bot");
    const idle = await createAgent("idle-bot");
    const live = await createKeyByCookie(
      anaCookie,
      { name: "live", scopes: ["read"] },
      ops.id,
    );
    const revoked = await createKeyByCookie(
      anaCookie,
      { name: "revoked", scopes: ["read"] },
      ops.id,
    );
    await api(`/api/v1/agents/${ops.id}/api-keys/${revoked.id}`, {
      method: "DELETE",
      headers: withCookie(anaCookie),
    });
    const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();
    const adminKey = await createKeyByCookie(adminCookie, {
      name: "admin-24h",
      scopes: ["read", "admin"],
      expiresAt,
    });

    const res = await api("/api/v1/admin/agents", {
      headers: withCookie(adminCookie),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: OversightRow[] };
    // NOTE: grouped by owner, the default agent first, then by handle.
    expect(body.data.map((a) => a.handle)).toEqual([
      "admin-agente",
      "ana-agente",
      "idle-bot",
      "ops-bot",
    ]);
    const byHandle = new Map(body.data.map((row) => [row.handle, row]));
    expect(byHandle.get("admin-agente")).toMatchObject({
      isDefault: true,
      owner: { id: admin.id.toString(), handle: "admin", role: "ADMIN" },
    });
    expect(byHandle.get("idle-bot")).toMatchObject({
      id: idle.id,
      isDefault: false,
      owner: { id: ana.id.toString(), email: "ana@example.com", role: "USER" },
      apiKeys: [],
    });
    const opsKeys = byHandle.get("ops-bot")?.apiKeys ?? [];
    expect(opsKeys.map((k) => [k.name, k.revokedAt === null])).toEqual([
      ["live", true],
      ["revoked", false],
    ]);
    const adminKeys = byHandle.get("admin-agente")?.apiKeys ?? [];
    expect(adminKeys).toHaveLength(1);
    expect(adminKeys[0]).toMatchObject({
      name: "admin-24h",
      scopes: ["read", "admin"],
    });
    expect(adminKeys[0]?.expiresAt).not.toBeNull();
    const raw = JSON.stringify(body);
    for (const token of [live.token, revoked.token, adminKey.token]) {
      expect(raw).not.toContain(token);
    }
  });

  test("an admin revokes anyone's key: it stops working and the owner's agent records the admin as actor", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const adminCookie = await sessionCookieFor(admin);
    const anaCookie = await sessionCookieFor(ana);
    const key = await createKeyByCookie(anaCookie, {
      name: "notebook",
      scopes: ["read"],
    });
    expect(
      (await api("/api/v1/me", { headers: withBearer(key.token) })).status,
    ).toBe(200);

    const revoke = () =>
      api(`/api/v1/admin/api-keys/${key.id}`, {
        method: "DELETE",
        headers: withCookie(adminCookie),
      });
    expect((await revoke()).status).toBe(200);
    expect(
      (await api("/api/v1/me", { headers: withBearer(key.token) })).status,
    ).toBe(401);
    // NOTE: idempotent, like every revoke.
    expect((await revoke()).status).toBe(200);

    const row = await prisma.apiKey.findUniqueOrThrow({
      where: { id: BigInt(key.id) },
    });
    const revokedActivities = await prisma.activity.findMany({
      where: { action: "api_key.revoked" },
    });
    expect(revokedActivities).toHaveLength(1);
    expect(revokedActivities[0]).toMatchObject({
      entityType: "USER",
      entityId: row.userId,
      actorId: admin.id,
      actorVia: "WEB",
    });

    expect(
      (
        await api("/api/v1/admin/api-keys/999999", {
          method: "DELETE",
          headers: withCookie(adminCookie),
        })
      ).status,
    ).toBe(404);
  });

  test("the oversight is the web session of an ADMIN only: a USER gets 403, and so does any key, admin-scoped included", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const anaCookie = await sessionCookieFor(ana);
    const adminCookie = await sessionCookieFor(admin);
    expect(
      (await api("/api/v1/admin/agents", { headers: withCookie(anaCookie) }))
        .status,
    ).toBe(403);
    const anaKey = await createKeyByCookie(anaCookie, {
      name: "k",
      scopes: ["read", "write"],
    });
    const adminKey = await createKeyByCookie(adminCookie, {
      name: "admin",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    for (const token of [anaKey.token, adminKey.token]) {
      expect(
        (await api("/api/v1/admin/agents", { headers: withBearer(token) }))
          .status,
      ).toBe(403);
      expect(
        (
          await api(`/api/v1/admin/api-keys/${anaKey.id}`, {
            method: "DELETE",
            headers: withBearer(token),
          })
        ).status,
      ).toBe(403);
    }
    expect(
      (
        await api(`/api/v1/admin/api-keys/${anaKey.id}`, {
          method: "DELETE",
          headers: withCookie(anaCookie),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await prisma.apiKey.findUniqueOrThrow({
          where: { id: BigInt(anaKey.id) },
        })
      ).revokedAt,
    ).toBeNull();
    expect((await api("/api/v1/admin/agents")).status).toBe(401);
  });
});
