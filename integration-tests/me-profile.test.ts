import { afterEach, expect, test } from "bun:test";
import { bearerChallenge } from "@/api/lib/auth";
import { todayIn } from "@/shared/handles";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { restoreClock, setClock } from "./helpers/clock";
import { waitForLockWaiter } from "./helpers/concurrency";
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

interface MeBody {
  user: {
    id: string;
    handle: string;
    name: string | null;
    email: string | null;
    kind: string;
    role: string;
    timezone: string;
    ownerId: string | null;
    avatarUrl: string | null;
    owner: {
      id: string;
      handle: string;
      name: string | null;
      avatarUrl: string | null;
    } | null;
  };
  via: string;
  scopes: string[];
  today: string;
}

const patchMe = (body: unknown, headers: Record<string, string>) =>
  json("/api/v1/me", "PATCH", body, headers);

const userActivities = () =>
  prisma.activity.findMany({
    where: { action: "user.updated" },
    orderBy: { id: "asc" },
  });

// NOTE: an agent of the person signed in with `cookie` (fazer-ai/projects#80) and a key for it, both
// through the owner's web routes.
async function agentWithKey(cookie: string, handle: string) {
  const created = await json(
    "/api/v1/agents",
    "POST",
    { handle, name: "Ops" },
    withCookie(cookie),
  );
  expect(created.status).toBe(201);
  const agent = (await created.json()) as { id: string };
  const key = await createKeyByCookie(
    cookie,
    { name: "k", scopes: ["read", "write"] },
    agent.id,
  );
  return { agent, agentKey: key };
}

describeIntegration("PATCH /api/v1/me through the real app", () => {
  afterEach(restoreClock);

  test("a person edits their own name, handle and timezone, and GET /me follows", async () => {
    // NOTE: the 16th in UTC and still the 15th in São Paulo, the zone the person leaves.
    setClock(new Date("2026-10-16T01:00:00.000Z"));
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
    });
    const cookie = await sessionCookieFor(ana);

    const res = await patchMe(
      { name: "  Ana Souza ", handle: "Ana.Souza", timezone: "UTC" },
      withCookie(cookie),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as MeBody;
    expect(body.user).toEqual({
      id: ana.id.toString(),
      handle: "ana.souza",
      name: "Ana Souza",
      email: "ana@example.com",
      kind: "HUMAN",
      role: "USER",
      timezone: "UTC",
      ownerId: null,
      avatarUrl: null,
      owner: null,
    });
    expect(body.via).toBe("WEB");
    expect(body.today).toBe("2026-10-16");

    const me = (await (
      await api("/api/v1/me", { headers: withCookie(cookie) })
    ).json()) as MeBody;
    expect(me.user.timezone).toBe("UTC");
    expect(me.user.handle).toBe("ana.souza");
    expect(me.today).toBe("2026-10-16");

    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    expect(row.handle).toBe("ana.souza");
    expect(row.timezone).toBe("UTC");
    expect(row.name).toBe("Ana Souza");

    // NOTE: the audit row is the person's own entity, acted on by the person, and names only what
    // the patch changed.
    const rows = await userActivities();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entityType: "USER",
      entityId: ana.id,
      actorId: ana.id,
      actorVia: "WEB",
      action: "user.updated",
      before: { name: "Ana", handle: "ana", timezone: "America/Sao_Paulo" },
      after: { name: "Ana Souza", handle: "ana.souza", timezone: "UTC" },
    });

    // NOTE: the old handle is free again and the new one is what /people finds.
    const people = (await (
      await api("/api/v1/people?q=souza", { headers: withCookie(cookie) })
    ).json()) as { data: Array<{ handle: string }> };
    expect(people.data.map((p) => p.handle)).toEqual(["ana.souza"]);
    const bia = await createHuman({ email: "bia@example.com", handle: "bia" });
    const takeOld = await patchMe(
      { handle: "ana" },
      withCookie(await sessionCookieFor(bia)),
    );
    expect(takeOld.status).toBe(200);
  });

  test("the date in `today` is the caller's: at 22:00 in São Paulo, UTC is already tomorrow", () => {
    const tenPmInSaoPaulo = new Date("2026-09-24T01:00:00Z");
    expect(todayIn("America/Sao_Paulo", tenPmInSaoPaulo)).toBe("2026-09-23");
    expect(todayIn("UTC", tenPmInSaoPaulo)).toBe("2026-09-24");
  });

  test("a handle someone else holds is a 409, in any case, and nothing is saved", async () => {
    await createHuman({ email: "ops@example.com", handle: "ops" });
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
    });
    const cookie = await sessionCookieFor(ana);

    for (const handle of ["ops", "OPS"]) {
      const res = await patchMe(
        { handle, timezone: "UTC", name: "Changed" },
        withCookie(cookie),
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: expect.any(String) });
    }

    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    expect(row).toMatchObject({
      handle: "ana",
      timezone: "America/Sao_Paulo",
      name: "Ana",
    });
    expect(await userActivities()).toHaveLength(0);
  });

  test("a handle an agent holds is taken too", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const created = await json(
      "/api/v1/agents",
      "POST",
      { handle: "ops-bot", name: "Ops" },
      withCookie(cookie),
    );
    expect(created.status).toBe(201);
    const res = await patchMe({ handle: "ops-bot" }, withCookie(cookie));
    expect(res.status).toBe(409);
    // NOTE: the default agent every person is born with holds its handle too.
    const bia = await createHuman({ email: "bia@example.com", handle: "bia" });
    const taken = await patchMe(
      { handle: "admin-agente" },
      withCookie(await sessionCookieFor(bia)),
    );
    expect(taken.status).toBe(409);
  });

  test("an agent cannot change its own handle: 403, nothing written, no activity", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const { agent, agentKey } = await agentWithKey(cookie, "ops-bot");

    const res = await patchMe(
      { handle: "ops-bot-2" },
      withBearer(agentKey.token),
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe(
      "An agent's handle is set when the agent is created and cannot be changed",
    );
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: BigInt(agent.id) },
    });
    expect(row.handle).toBe("ops-bot");
    expect(await userActivities()).toHaveLength(0);

    // NOTE: resending the agent's own current handle is refused too: the rule is "no `handle` in
    // an agent's own PATCH /me body", not "no effective change". name and timezone stay open.
    const noop = await patchMe(
      { handle: "ops-bot" },
      withBearer(agentKey.token),
    );
    expect(noop.status).toBe(403);

    const allowed = await patchMe(
      { name: "Ops Bot", timezone: "UTC" },
      withBearer(agentKey.token),
    );
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as MeBody).user).toMatchObject({
      handle: "ops-bot",
      name: "Ops Bot",
      timezone: "UTC",
    });
  });

  test("an invalid handle or timezone is a 422 and nothing is saved", async () => {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const cookie = await sessionCookieFor(ana);

    for (const body of [
      { handle: "_ana" },
      { handle: "a" },
      { handle: "ana souza" },
      { handle: "x".repeat(33) },
      { timezone: "Mars/Olympus" },
      { timezone: "" },
      { name: "x".repeat(201) },
    ]) {
      const res = await patchMe(body, withCookie(cookie));
      expect(`${JSON.stringify(body)} -> ${res.status}`).toBe(
        `${JSON.stringify(body)} -> 422`,
      );
    }
    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    expect(row.handle).toBe("ana");
    expect(row.timezone).toBe("America/Sao_Paulo");
    expect(await userActivities()).toHaveLength(0);
  });

  test("a patch that changes nothing answers the current state and writes nothing", async () => {
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
    });
    const cookie = await sessionCookieFor(ana);
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: ana.id },
    });

    for (const body of [
      {},
      { name: "Ana" },
      { name: " Ana " },
      { handle: "ANA" },
      { timezone: "America/Sao_Paulo" },
      { name: "Ana", handle: "ana", timezone: "America/Sao_Paulo" },
    ]) {
      const res = await patchMe(body, withCookie(cookie));
      expect(res.status).toBe(200);
      expect(((await res.json()) as MeBody).user.handle).toBe("ana");
    }

    const after = await prisma.user.findUniqueOrThrow({
      where: { id: ana.id },
    });
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect(await userActivities()).toHaveLength(0);
  });

  test("a blank or null name clears it", async () => {
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
    });
    const cookie = await sessionCookieFor(ana);

    const blank = await patchMe({ name: "   " }, withCookie(cookie));
    expect(blank.status).toBe(200);
    expect(((await blank.json()) as MeBody).user.name).toBeNull();
    const again = await patchMe({ name: null }, withCookie(cookie));
    expect(again.status).toBe(200);

    const rows = await userActivities();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.before).toEqual({ name: "Ana" });
    expect(rows[0]?.after).toEqual({ name: null });
  });

  test("it needs a credential and the write scope; an agent's key edits the agent itself", async () => {
    const anonymous = await patchMe({ timezone: "UTC" }, {});
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe(CHALLENGE);

    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const readOnly = await createKeyByCookie(cookie, {
      name: "ro",
      scopes: ["read"],
    });
    const refused = await patchMe(
      { timezone: "UTC" },
      withBearer(readOnly.token),
    );
    expect(refused.status).toBe(403);

    // NOTE: a key belongs to an agent (fazer-ai/projects#80), so PATCH /me by key edits that agent,
    // here the default one, never the person who owns it.
    const writer = await createKeyByCookie(cookie, {
      name: "rw",
      scopes: ["read", "write"],
    });
    const byKey = await patchMe(
      { timezone: "Europe/Lisbon" },
      withBearer(writer.token),
    );
    expect(byKey.status).toBe(200);
    const byKeyBody = (await byKey.json()) as MeBody;
    expect(byKeyBody.via).toBe("API_KEY");
    const defaultAgent = await defaultAgentOf(admin.id);
    expect(byKeyBody.user).toMatchObject({
      id: defaultAgent.id.toString(),
      kind: "AGENT",
      ownerId: admin.id.toString(),
      timezone: "Europe/Lisbon",
    });
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: admin.id } }))
        .timezone,
    ).toBe("America/Sao_Paulo");

    const { agent, agentKey } = await agentWithKey(cookie, "ops-bot");
    // NOTE: the 16th in Tokyo and still the 15th in UTC and São Paulo.
    setClock(new Date("2026-10-15T20:00:00.000Z"));
    const agentPatch = await patchMe(
      { timezone: "Asia/Tokyo" },
      withBearer(agentKey.token),
    );
    expect(agentPatch.status).toBe(200);
    const agentMe = (await agentPatch.json()) as MeBody;
    expect(agentMe.user).toMatchObject({
      handle: "ops-bot",
      kind: "AGENT",
      timezone: "Asia/Tokyo",
    });
    expect(agentMe.today).toBe("2026-10-16");

    const rows = await userActivities();
    expect(
      rows.map((r) => [r.entityId, r.actorId, r.actorVia, r.after]),
    ).toEqual([
      [
        defaultAgent.id,
        defaultAgent.id,
        "API_KEY",
        { timezone: "Europe/Lisbon" },
      ],
      [
        BigInt(agent.id),
        BigInt(agent.id),
        "API_KEY",
        { timezone: "Asia/Tokyo" },
      ],
    ]);
  });

  test("the same Idempotency-Key replays the recorded answer; a different body under it is a 422", async () => {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const cookie = await sessionCookieFor(ana);
    const headers = withCookie(cookie, { "idempotency-key": "profile-1" });

    const first = await patchMe({ timezone: "UTC" }, headers);
    expect(first.status).toBe(200);
    const firstBody = await first.text();
    // NOTE: something else changes the row in between; the replay still answers what the first
    // call answered, and does not apply the patch a second time.
    await prisma.user.update({
      where: { id: ana.id },
      data: { timezone: "Europe/Lisbon" },
    });
    const replay = await patchMe({ timezone: "UTC" }, headers);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.text()).toBe(firstBody);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: ana.id } })).timezone,
    ).toBe("Europe/Lisbon");

    const mismatch = await patchMe({ timezone: "Asia/Tokyo" }, headers);
    expect(mismatch.status).toBe(422);
    expect(await userActivities()).toHaveLength(1);
  });

  // NOTE: the patch runs inside the ledger's transaction, so it commits together with the recorded
  // response or not at all. A trigger fails the ledger's completion for one key; the patch must roll
  // back with it, or a retry would answer from a ledger that never recorded a change that happened.
  test("the patch commits with its recorded response or not at all", async () => {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const cookie = await sessionCookieFor(ana);
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION test_fail_ledger_completion() RETURNS trigger AS $$
      BEGIN
        IF NEW.key = 'fail-on-complete' AND NEW.completed_at IS NOT NULL THEN
          RAISE EXCEPTION 'injected ledger failure';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(
      "CREATE TRIGGER test_fail_ledger_completion BEFORE UPDATE ON idempotency_keys FOR EACH ROW EXECUTE FUNCTION test_fail_ledger_completion()",
    );
    try {
      const res = await patchMe(
        { timezone: "UTC" },
        withCookie(cookie, { "idempotency-key": "fail-on-complete" }),
      );
      expect(res.status).toBe(500);
    } finally {
      await prisma.$executeRawUnsafe(
        "DROP TRIGGER IF EXISTS test_fail_ledger_completion ON idempotency_keys",
      );
      await prisma.$executeRawUnsafe(
        "DROP FUNCTION IF EXISTS test_fail_ledger_completion()",
      );
    }

    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    expect(row.timezone).toBe("America/Sao_Paulo");
    expect(await userActivities()).toHaveLength(0);
    expect(
      await prisma.idempotencyKey.count({ where: { key: "fail-on-complete" } }),
    ).toBe(0);
  });

  test("the audit preimage is read under the update's row lock, so concurrent patches chain", async () => {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const { updateOwnProfile } = await import(
      "@/api/features/core/principals/principals.service"
    );

    // NOTE: same shape as the agent test in activity.test.ts: the holder locks the row first, the
    // patch is started only then and ends up blocked, and only then does the holder change the
    // timezone and commit. With `FOR UPDATE` the patch's read waits, so its `before` is the
    // holder's value; with a plain read it would be the stale "America/Sao_Paulo".
    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${ana.id} FOR UPDATE`;
      locked();
      await held;
      await tx.user.update({
        where: { id: ana.id },
        data: { timezone: "Europe/Lisbon" },
      });
    });
    await holderHasLock;
    const patch = inOrganization(1n, () =>
      updateOwnProfile(ana.id, { timezone: "UTC" }, { via: "WEB" }),
    );
    patch.catch(() => undefined);
    await waitForLockWaiter();
    release();
    await holder;
    expect((await patch)?.timezone).toBe("UTC");

    const rows = await userActivities();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.before).toEqual({ timezone: "Europe/Lisbon" });
    expect(rows[0]?.after).toEqual({ timezone: "UTC" });
  });

  test("two people racing for one handle: one gets it, the other a 409", async () => {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const bia = await createHuman({ email: "bia@example.com", handle: "bia" });
    const [a, b] = await Promise.all([
      patchMe({ handle: "lead" }, withCookie(await sessionCookieFor(ana))),
      patchMe({ handle: "lead" }, withCookie(await sessionCookieFor(bia))),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const holders = await prisma.user.findMany({ where: { handle: "lead" } });
    expect(holders).toHaveLength(1);
    expect(await userActivities()).toHaveLength(1);
  });
});
