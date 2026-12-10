import { afterEach, beforeEach, expect, test } from "bun:test";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData, toolError } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";

// NOTE: An agent edits its own profile and its owner's over MCP, through the services of `PATCH /me`,
// `PATCH /me/owner` and the photo routes: what the tools write is what REST reads back, the activity
// names the agent, and the handle is never an argument. Photos without a bucket, so the suite needs
// no MinIO; the bucket path is the photo routes' own, covered in photos.test.ts.

const logo = await Bun.file("public/assets/logo.png").bytes();
const square = await new Bun.Image(logo)
  .resize(300, 300, { fit: "fill" })
  .png()
  .bytes();
const squareBase64 = Buffer.from(square).toString("base64");

interface Person {
  id: string;
  handle: string;
  name: string | null;
  kind: string;
  timezone: string;
  avatarUrl: string | null;
  owner: { id: string; handle: string } | null;
}

async function setup() {
  const person = await createHuman({
    email: "perfil@example.com",
    handle: "perfil",
    name: "Perfil",
  });
  const cookie = await sessionCookieFor(person);
  const key = await createKeyByCookie(cookie, {
    name: "mcp",
    scopes: ["read", "write"],
  });
  const token = key.token;
  const readOnly = (
    await createKeyByCookie(cookie, { name: "ro", scopes: ["read"] })
  ).token;
  const me = (await (
    await api("/api/v1/me", { headers: withBearer(token) })
  ).json()) as { user: { id: string; handle: string } };
  return { person, cookie, token, keyId: key.id, readOnly, agent: me.user };
}

async function restPerson(token: string, handle: string): Promise<Person> {
  const res = await api(`/api/v1/people/${handle}`, {
    headers: withBearer(token),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Person;
}

describeIntegration("profiles over MCP", () => {
  let saved: typeof config.attachments;
  beforeEach(() => {
    saved = config.attachments;
    config.attachments = null;
  });
  afterEach(() => {
    config.attachments = saved;
  });

  test("profile_update changes the agent's own name, timezone and photo, as REST reads them", async () => {
    const { token, agent } = await setup();
    const out = await toolData<{ before: Person; after: Person }>(
      token,
      "profile_update",
      {
        name: "Assistente",
        timezone: "America/Sao_Paulo",
        photo: { imageBase64: squareBase64 },
      },
    );
    expect(out.before.id).toBe(agent.id);
    expect(out.after).toMatchObject({
      handle: agent.handle,
      name: "Assistente",
      timezone: "America/Sao_Paulo",
      kind: "AGENT",
    });
    expect(out.after.avatarUrl).toMatch(/^\/api\/v1\/photos\//);
    expect(await restPerson(token, agent.handle)).toEqual(out.after);

    const cleared = await toolData<{ after: Person }>(token, "profile_update", {
      name: null,
      photo: null,
    });
    expect(cleared.after.name).toBeNull();
    expect(cleared.after.avatarUrl).toBeNull();
    expect(cleared.after.timezone).toBe("America/Sao_Paulo");

    // NOTE: the handle is not an argument at all, so it is refused by the schema.
    expect(
      (await toolError(token, "profile_update", { handle: "outro" })).code,
    ).toBe("invalid_arguments");
  });

  test("owner_profile_update changes the owner, recorded as the agent's doing, and leaves the agent alone", async () => {
    const { person, token, agent } = await setup();
    const out = await toolData<{ before: Person; after: Person }>(
      token,
      "owner_profile_update",
      {
        name: "Perfil Novo",
        timezone: "Europe/Lisbon",
        photo: { imageBase64: squareBase64 },
      },
    );
    expect(out.before).toMatchObject({ handle: "perfil", name: "Perfil" });
    expect(out.after).toMatchObject({
      id: person.id.toString(),
      handle: "perfil",
      name: "Perfil Novo",
      timezone: "Europe/Lisbon",
      kind: "HUMAN",
    });
    expect(out.after.avatarUrl).toMatch(/^\/api\/v1\/photos\//);
    expect(await restPerson(token, "perfil")).toEqual(out.after);
    expect((await restPerson(token, agent.handle)).name).not.toBe(
      "Perfil Novo",
    );

    const activity = await prisma.activity.findFirst({
      where: { entityId: person.id, action: "user.updated" },
      orderBy: { id: "desc" },
    });
    expect(activity?.actorId).toBe(BigInt(agent.id));

    const removed = await toolData<{ after: Person }>(
      token,
      "owner_profile_update",
      { photo: null },
    );
    expect(removed.after.avatarUrl).toBeNull();
    expect(removed.after.name).toBe("Perfil Novo");
  });

  test("the refusals are the REST ones: a read-only key, an unknown timezone, bytes that are not an image", async () => {
    const { token, readOnly } = await setup();
    expect(
      (await toolError(readOnly, "owner_profile_update", { name: "x" })).code,
    ).toBe("forbidden");
    expect(
      (await toolError(token, "profile_update", { timezone: "Marte/Olimpo" }))
        .code,
    ).toBe("unprocessable");
    expect(
      (
        await toolError(token, "owner_profile_update", {
          photo: {
            imageBase64: Buffer.from("not an image").toString("base64"),
          },
        })
      ).code,
    ).toBe("unprocessable");
    expect((await restPerson(token, "perfil")).avatarUrl).toBeNull();
  });

  test("an idempotency key replays the first answer", async () => {
    const { token } = await setup();
    const first = await toolData(token, "owner_profile_update", {
      name: "Uma vez",
      idempotencyKey: "perfil-1",
    });
    await prisma.user.updateMany({
      where: { handle: "perfil" },
      data: { name: "Mudou" },
    });
    expect(
      await toolData(token, "owner_profile_update", {
        name: "Uma vez",
        idempotencyKey: "perfil-1",
      }),
    ).toEqual(first);
    expect((await restPerson(token, "perfil")).name).toBe("Mudou");
  });

  // NOTE: Codex r1 on #593. The photo routes take the image as the body and skip the ledger, so the
  // activity names the key that asked through the credential context, as every other write does.
  test("REST photo writes record the key that asked, for the owner's photo and the agent's own", async () => {
    const { person, token, keyId, agent } = await setup();
    for (const [path, subject] of [
      ["/api/v1/me/owner/photo", person.id],
      ["/api/v1/me/photo", BigInt(agent.id)],
    ] as const) {
      const put = await api(path, {
        method: "PUT",
        headers: { ...withBearer(token), "content-type": "image/png" },
        body: Buffer.from(square),
      });
      expect(put.status).toBe(200);
      const del = await api(path, {
        method: "DELETE",
        headers: withBearer(token),
      });
      expect(del.status).toBe(200);
      const rows = await prisma.activity.findMany({
        where: { entityId: subject, action: "user.updated" },
        select: { actorKeyId: true },
      });
      expect(rows.length).toBe(2);
      for (const row of rows) expect(row.actorKeyId?.toString()).toBe(keyId);
    }
  });

  // NOTE: Codex r2 on #593. The agent editing its owner and the owner editing that agent in Settings
  // took the two rows' locks in opposite orders, and Postgres aborted one with a deadlock.
  // NOTE: Codex r3 on #593: the owner setting the agent's photo held its own row first, the reverse.
  test("an agent editing its owner while the owner edits the agent never deadlocks", async () => {
    const { cookie, token, agent } = await setup();
    const putPhoto = (path: string, headers: Record<string, string>) =>
      api(path, {
        method: "PUT",
        headers: { ...headers, "content-type": "image/png" },
        body: Buffer.from(square),
      });
    const writes = [
      (i: number) =>
        json(
          "/api/v1/me/owner",
          "PATCH",
          { name: `Dono ${i}` },
          withBearer(token),
        ),
      (i: number) =>
        json(
          `/api/v1/agents/${agent.id}`,
          "PATCH",
          { name: `Agente ${i}` },
          withCookie(cookie),
        ),
      () => putPhoto("/api/v1/me/owner/photo", withBearer(token)),
      () => putPhoto(`/api/v1/agents/${agent.id}/photo`, withCookie(cookie)),
    ];
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        (writes[i % writes.length] as (i: number) => Promise<Response>)(i),
      ),
    );
    expect(results.map((res) => res.status)).toEqual(Array(16).fill(200));
  });

  test("REST: PATCH /me/owner from an agent's key, 403 from a session, and the agent's own handle stays fixed", async () => {
    const { cookie, token } = await setup();
    const ok = await json(
      "/api/v1/me/owner",
      "PATCH",
      { timezone: "Asia/Tokyo" },
      withBearer(token),
    );
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Person).timezone).toBe("Asia/Tokyo");
    const session = await json(
      "/api/v1/me/owner",
      "PATCH",
      { name: "x" },
      withCookie(cookie),
    );
    expect(session.status).toBe(403);
    const handle = await json(
      "/api/v1/me/owner",
      "PATCH",
      { handle: "outro" },
      withBearer(token),
    );
    expect(handle.status).toBe(403);
    expect((await restPerson(token, "perfil")).handle).toBe("perfil");
    expect(
      (
        await json(
          "/api/v1/me",
          "PATCH",
          { handle: "x-bot" },
          withBearer(token),
        )
      ).status,
    ).toBe(403);
  });
});
