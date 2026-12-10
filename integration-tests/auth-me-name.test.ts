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

// NOTE: The template's name endpoint (bunfire#251) next to the one the app already had. Both write
// through `updateOwnProfile`, and the tests below pin that they agree on the trim, on a blank name
// clearing it and on the limit, measured through the real app on both routes.

interface SessionUser {
  id: string;
  email: string | null;
  name: string | null;
  role: string;
  avatarUrl: string | null;
}

const patchAuthMe = (body: unknown, headers: Record<string, string> = {}) =>
  json("/api/auth/me", "PATCH", body, headers);

const patchV1Me = (body: unknown, headers: Record<string, string>) =>
  json("/api/v1/me", "PATCH", body, headers);

const nameOf = async (id: bigint) =>
  (await prisma.user.findUniqueOrThrow({ where: { id } })).name;

// NOTE: Created BEFORE the session user in every test, so it takes the first id after the
// `RESTART IDENTITY` truncate. A write aimed at a fixed id (1) instead of the caller's own would
// land on this row, and every test checks it is left alone.
const createBystander = () =>
  createHuman({ email: "bia@example.com", handle: "bia", name: "Bia" });

describeIntegration("PATCH /api/auth/me through the real app", () => {
  test("saves the trimmed name, answers the session user, and GET /auth/me follows", async () => {
    const bia = await createBystander();
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
    });
    const cookie = await sessionCookieFor(ana);

    const res = await patchAuthMe(
      { name: "  Ana Souza  " },
      withCookie(cookie),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { user: SessionUser }).user).toEqual({
      id: ana.id.toString(),
      email: "ana@example.com",
      name: "Ana Souza",
      role: "USER",
      avatarUrl: null,
    });
    expect(await nameOf(ana.id)).toBe("Ana Souza");

    const me = (await (
      await api("/api/auth/me", { headers: withCookie(cookie) })
    ).json()) as { user: SessionUser };
    expect(me.user.name).toBe("Ana Souza");
    expect(await nameOf(bia.id)).toBe("Bia");
  });

  test("records the same `user.updated` activity as the v1 route, acted on the web", async () => {
    const bia = await createBystander();
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
    });
    await patchAuthMe(
      { name: "Ana Souza" },
      withCookie(await sessionCookieFor(ana)),
    );

    const rows = await prisma.activity.findMany({
      where: { action: "user.updated" },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entityType: "USER",
      entityId: ana.id,
      actorId: ana.id,
      actorVia: "WEB",
      before: { name: "Ana" },
      after: { name: "Ana Souza" },
    });
    expect(await nameOf(bia.id)).toBe("Bia");
  });

  test("a blank name clears it on both routes", async () => {
    const bia = await createBystander();
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
    });
    const cookie = withCookie(await sessionCookieFor(ana));

    const viaAuth = await patchAuthMe({ name: "   " }, cookie);
    expect(viaAuth.status).toBe(200);
    expect(((await viaAuth.json()) as { user: SessionUser }).user.name).toBe(
      null,
    );
    expect(await nameOf(ana.id)).toBeNull();

    await patchAuthMe({ name: "Ana" }, cookie);
    const viaV1 = await patchV1Me({ name: "   " }, cookie);
    expect(viaV1.status).toBe(200);
    expect(await nameOf(ana.id)).toBeNull();
    expect(await nameOf(bia.id)).toBe("Bia");
  });

  test("both routes take a 200-character name and refuse 201 with a 422, writing nothing", async () => {
    const bia = await createBystander();
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
    });
    const cookie = withCookie(await sessionCookieFor(ana));
    const longest = "a".repeat(200);
    const tooLong = "b".repeat(201);

    for (const patch of [patchAuthMe, patchV1Me]) {
      const refused = await patch({ name: tooLong }, cookie);
      expect(refused.status).toBe(422);
      expect(await nameOf(ana.id)).toBe("Ana");
    }
    for (const patch of [patchAuthMe, patchV1Me]) {
      await prisma.user.update({
        where: { id: ana.id },
        data: { name: "Ana" },
      });
      const ok = await patch({ name: longest }, cookie);
      expect(ok.status).toBe(200);
      expect(await nameOf(ana.id)).toBe(longest);
    }
    expect(await nameOf(bia.id)).toBe("Bia");
  });

  test("an anonymous request is a 401 and a Bearer key is not a session here", async () => {
    const bia = await createBystander();
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
    });
    expect((await patchAuthMe({ name: "Mallory" })).status).toBe(401);

    const key = await createKeyByCookie(await sessionCookieFor(ana), {
      name: "k",
      scopes: ["read", "write"],
    });
    const viaKey = await patchAuthMe(
      { name: "Mallory" },
      withBearer(key.token),
    );
    expect(viaKey.status).toBe(401);
    expect(await nameOf(ana.id)).toBe("Ana");
    expect(await nameOf(bia.id)).toBe("Bia");
  });
});
