import { expect, test } from "bun:test";
import { recordActivity } from "@/api/features/core/activity/activity.service";
import { createApiKey } from "@/api/features/core/api-keys/api-keys.service";
import { updateAgent } from "@/api/features/core/principals/principals.service";
import { bearerChallenge } from "@/api/lib/auth";
import { MAX_BIGINT_ID } from "@/shared/ids";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { waitForLockWaiter } from "./helpers/concurrency";
import { withOrphanSchema } from "./helpers/orphan-schema";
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
import { createProject, createTask } from "./helpers/tasks";

// NOTE: `/changes` hides anything younger than this so a long transaction cannot commit an id
// below one a reader already passed. A test that wants to SEE its own activity ages it past the
// window with `ageChanges()`; the race test below measures against the window itself, in real time,
// which is why it is imported rather than retyped.
const { CHANGES_VISIBILITY_DELAY_MS } = await import(
  "@/api/features/core/activity/activity.service"
);

interface Change {
  id: string;
  at: string;
  actor: { id: string; handle: string; kind: string } | null;
  via: string;
  keyId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  before: unknown;
  after: unknown;
  meta: Record<string, unknown> | null;
}

async function changes(
  query: string,
  headers: Record<string, string>,
): Promise<{ status: number; data: Change[]; nextCursor: string }> {
  const res = await api(`/api/v1/changes${query}`, { headers });
  if (res.status !== 200)
    return { status: res.status, data: [], nextCursor: "" };
  const body = (await res.json()) as { data: Change[]; nextCursor: string };
  return { status: res.status, ...body };
}

describeIntegration("activity feed through the real app", () => {
  withOrphanSchema();

  test("creating and revoking a key by cookie records both activities, and a chained read repeats nothing", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
      name: "Admin",
    });
    const cookie = await sessionCookieFor(admin);
    // NOTE: a person's keys belong to their agents (fazer-ai/projects#80): the key is minted on the
    // default agent and revoked on the owner's route for it.
    const agent = await defaultAgentOf(admin.id);
    const key = await createKeyByCookie(cookie, {
      name: "laptop",
      scopes: ["read", "write"],
    });

    const revoked = await api(`/api/v1/agents/${agent.id}/api-keys/${key.id}`, {
      method: "DELETE",
      headers: withCookie(cookie),
    });
    expect(revoked.status).toBe(200);
    await ageChanges();

    const first = await changes("?since=0", withCookie(cookie));
    expect(first.data.map((c) => c.action)).toEqual([
      "api_key.created",
      "api_key.revoked",
    ]);
    const created = first.data[0] as Change;
    expect(created.actor).toMatchObject({
      id: admin.id.toString(),
      handle: "admin",
      kind: "HUMAN",
    });
    expect(created.via).toBe("WEB");
    // NOTE: a browser session used no key, so the row names none.
    expect(created.keyId).toBeNull();
    expect(created.entityType).toBe("USER");
    // NOTE: the entity is whose key it is (the agent); the actor is who minted it (the owner).
    expect(created.entityId).toBe(agent.id.toString());
    expect(created.meta?.prefix).toBe(key.prefix);
    expect(created.meta?.keyId).toBe(key.id);
    // NOTE: the revocation names the key the same way the creation did: the issue lists
    // `meta.keyId` and `meta.prefix` for both verbs, and the prefix is what a person matches
    // against their key list.
    expect(first.data[1]?.meta).toEqual({ keyId: key.id, prefix: key.prefix });

    // NOTE: the cursor contract: reading again from what the last page returned yields nothing,
    // rather than the same rows a second time.
    const second = await changes(
      `?since=${first.nextCursor}`,
      withCookie(cookie),
    );
    expect(second.data).toEqual([]);
    expect(second.nextCursor).toBe(first.nextCursor);
  });

  test("a revoke that changes nothing does not record a second activity", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const agent = await defaultAgentOf(admin.id);
    const key = await createKeyByCookie(cookie, {
      name: "laptop",
      scopes: ["read"],
    });

    for (let i = 0; i < 2; i++) {
      const res = await api(`/api/v1/agents/${agent.id}/api-keys/${key.id}`, {
        method: "DELETE",
        headers: withCookie(cookie),
      });
      expect(res.status).toBe(200);
    }
    await ageChanges();

    const feed = await changes("?since=0", withCookie(cookie));
    // NOTE: the second DELETE is idempotent and answers 200, but nothing changed, so the feed must
    // not claim the key was revoked twice: it would describe an event that never happened.
    expect(
      feed.data.filter((c) => c.action === "api_key.revoked"),
    ).toHaveLength(1);
  });

  test("a mutation authenticated by Bearer records the agent as the actor, via API_KEY", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const agentRes = await json(
      "/api/v1/agents",
      "POST",
      { handle: "robo", name: "Robo" },
      withCookie(cookie),
    );
    expect(agentRes.status).toBe(201);
    const agent = (await agentRes.json()) as { id: string };
    const agentKey = await createKeyByCookie(
      cookie,
      { name: "prod", scopes: ["read", "write"] },
      agent.id,
    );

    // NOTE: an agent's key cannot mint keys (the route is the web session's), so the agent's own
    // write here is renaming itself, which it may do.
    const own = await json(
      "/api/v1/me",
      "PATCH",
      { name: "Robo 2" },
      withBearer(agentKey.token),
    );
    expect(own.status).toBe(200);
    await ageChanges();

    // NOTE: the owner reads the activities of their own agent's entity.
    const feed = await changes("?since=0", withCookie(cookie));
    const byAgent = feed.data.filter((c) => c.via === "API_KEY");
    expect(byAgent).toHaveLength(1);
    expect(byAgent[0]?.action).toBe("user.updated");
    expect(byAgent[0]?.actor).toMatchObject({
      id: agent.id,
      handle: "robo",
      kind: "AGENT",
    });
    expect(byAgent[0]?.entityId).toBe(agent.id);
    // NOTE: the key the agent used is on the row (fazer-ai/projects#80).
    expect(byAgent[0]?.keyId).toBe(agentKey.id);
  });

  test("creating and updating an agent records both on the agent's own entity", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const created = await json(
      "/api/v1/agents",
      "POST",
      { handle: "atividade-bot", name: "Bot" },
      withCookie(cookie),
    );
    const agent = (await created.json()) as { id: string };
    const patched = await json(
      `/api/v1/agents/${agent.id}`,
      "PATCH",
      { name: "Bot renomeado" },
      withCookie(cookie),
    );
    expect(patched.status).toBe(200);
    await ageChanges();

    const feed = await changes("?since=0", withCookie(cookie));
    const actions = feed.data.map((c) => `${c.action}:${c.entityId}`);
    expect(actions).toEqual([
      `agent.created:${agent.id}`,
      `agent.updated:${agent.id}`,
    ]);
    const update = feed.data[1] as Change;
    expect(update.actor?.handle).toBe("admin");
    // NOTE: an audit row that says "updated" without saying what changed is not an audit row.
    expect(JSON.stringify(update.before)).toContain("Bot");
    expect(JSON.stringify(update.after)).toContain("Bot renomeado");
  });

  test("the row is written as an outbox entry, with the two indexes the feed reads by", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    await createKeyByCookie(cookie, { name: "laptop", scopes: ["read"] });

    const rows = await prisma.activity.findMany();
    expect(rows).toHaveLength(1);
    // NOTE: nothing has dispatched it yet, and that is precisely how the fase-2 dispatcher will
    // find it.
    expect(rows[0]?.dispatchedAt).toBeNull();
    expect(rows[0]?.createdAt).toBeInstanceOf(Date);

    const indexes = await prisma.$queryRaw<Array<{ indexdef: string }>>`
      SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'activities'
    `;
    const defs = indexes.map((i) => i.indexdef).join("\n");
    // NOTE: the issue names both mechanisms, so they are asserted as mechanisms: the partial one is
    // what keeps the dispatcher's scan proportional to the undispatched tail instead of the table,
    // and the composite one is what answers "the history of this entity".
    expect(defs).toMatch(/\(id\)\s*WHERE\s*\(?dispatched_at IS NULL/i);
    expect(defs).toMatch(/entity_type, entity_id, id/i);
  });

  test("an activity younger than the window is invisible, and visible once it ages", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    await createKeyByCookie(cookie, { name: "laptop", scopes: ["read"] });

    const immediately = await changes("?since=0", withCookie(cookie));
    expect(immediately.data).toEqual([]);
    expect(immediately.nextCursor).toBe("0");

    await ageChanges();
    const later = await changes("?since=0", withCookie(cookie));
    expect(later.data).toHaveLength(1);
  });

  test("chained reads with limit=1 cover every row exactly once", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    for (const name of ["a", "b", "c"]) {
      await createKeyByCookie(cookie, { name, scopes: ["read"] });
    }
    await ageChanges();

    const seen: string[] = [];
    let cursor = "0";
    for (let page = 0; page < 5; page++) {
      const res = await changes(`?since=${cursor}&limit=1`, withCookie(cookie));
      if (res.data.length === 0) break;
      seen.push(...res.data.map((c) => c.id));
      cursor = res.nextCursor;
    }

    expect(seen).toHaveLength(3);
    expect(new Set(seen).size).toBe(3);
    expect([...seen].sort()).toEqual(seen);
  });

  test("a row committed by a longer transaction is not skipped by a reader that passed it", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);

    // NOTE: the race the window exists for. The slow transaction takes the SMALLER id and commits
    // LAST; a reader with no delay would see the bigger id first, move its cursor past both, and
    // lose the smaller row forever.
    // A signal, not a sleep: on a slow runner a fixed sleep can end before `slow` inserts, and then
    // `fast` takes the smaller id and the test passes without exercising the race it describes.
    let slowWrote!: () => void;
    const slowHasWritten = new Promise<void>((resolve) => {
      slowWrote = resolve;
    });
    const slow = prisma.$transaction(async (tx) => {
      await recordActivity(tx, {
        entityType: "USER",
        entityId: admin.id,
        actorId: admin.id,
        actorVia: "SYSTEM",
        // NOTE: a marker, not an action the API records; the column takes any string.
        action: "test.slow" as never,
      });
      slowWrote();
      await Bun.sleep(1200);
    });
    await slowHasWritten;
    await prisma.$transaction(async (tx) => {
      await recordActivity(tx, {
        entityType: "USER",
        entityId: admin.id,
        actorId: admin.id,
        actorVia: "SYSTEM",
        action: "test.fast" as never,
      });
    });

    const midFlight = await changes("?since=0", withCookie(cookie));
    expect(midFlight.data).toEqual([]);

    await slow;
    await ageChanges();

    const seen: string[] = [];
    let cursor = midFlight.nextCursor;
    for (let page = 0; page < 5; page++) {
      const res = await changes(`?since=${cursor}&limit=1`, withCookie(cookie));
      if (res.data.length === 0) break;
      seen.push(...res.data.map((c) => c.action));
      cursor = res.nextCursor;
    }
    expect(seen.sort()).toEqual(["test.fast", "test.slow"]);
    // NOTE: and the race really happened: the transaction that committed last holds the lower id.
    const ids = await prisma.activity.findMany({
      where: { action: { in: ["test.slow", "test.fast"] } },
      select: { id: true, action: true },
      orderBy: { id: "asc" },
    });
    expect(ids.map((r) => r.action)).toEqual(["test.slow", "test.fast"]);
  });

  test("a row from a transaction older than the window does not surface ahead of a lower id still in flight", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const record =
      (action: string) => (tx: Parameters<typeof recordActivity>[0]) =>
        recordActivity(tx, {
          entityType: "USER",
          entityId: admin.id,
          actorId: admin.id,
          actorVia: "SYSTEM",
          action: action as never,
        });

    // NOTE: the case a transaction-start timestamp gets wrong. `old` has been open for longer
    // than the window when it finally writes its activity; `fresh` wrote a LOWER id a moment
    // earlier and is still running. With `created_at = now()` the old transaction's row would be
    // born already older than the window, become visible the instant it committed, be taken as the
    // cursor, and the lower id would be lost when `fresh` committed, even though both transactions
    // finished within two seconds. Stamped at the INSERT, the old row is as young as it really is.
    let freshWrote!: () => void;
    const freshHasWritten = new Promise<void>((resolve) => {
      freshWrote = resolve;
    });
    const old = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        await freshHasWritten;
        await record("test.old-transaction")(tx);
      },
      { timeout: 15_000 },
    );
    await Bun.sleep(CHANGES_VISIBILITY_DELAY_MS + 300);
    const fresh = prisma.$transaction(async (tx) => {
      await record("test.fresh-transaction")(tx);
      freshWrote();
      await Bun.sleep(800);
    });
    await old;

    const [probe] = await prisma.$queryRaw<Array<{ ageMs: number }>>`
      SELECT (extract(epoch FROM (clock_timestamp() - created_at)) * 1000)::float8 AS "ageMs"
      FROM activities WHERE action = 'test.old-transaction'
    `;
    expect(probe?.ageMs).toBeLessThan(CHANGES_VISIBILITY_DELAY_MS);
    const midFlight = await changes("?since=0", withCookie(cookie));
    expect(midFlight.data).toEqual([]);

    await fresh;
    await ageChanges();
    const seen: string[] = [];
    let cursor = midFlight.nextCursor;
    for (let page = 0; page < 5; page++) {
      const res = await changes(`?since=${cursor}&limit=1`, withCookie(cookie));
      if (res.data.length === 0) break;
      seen.push(...res.data.map((c) => c.action));
      cursor = res.nextCursor;
    }
    expect(seen).toEqual(["test.fresh-transaction", "test.old-transaction"]);
    // NOTE: two windows plus the in-flight hold, on purpose: the test measures time.
  }, 15_000);

  test("the audit preimage is read under the update's row lock, so concurrent patches chain", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const created = await json(
      "/api/v1/agents",
      "POST",
      { handle: "lock-bot", name: "Original" },
      withCookie(cookie),
    );
    const agentId = BigInt(((await created.json()) as { id: string }).id);

    // NOTE: the race, made deterministic by two signals and no sleeps. The holder takes the row
    // lock FIRST (the patch is not started until it has); the patch then runs and ends up blocked
    // on that lock; only then does the holder rename and commit. With `FOR UPDATE` the patch's read
    // is what blocks, so its preimage is the holder's name. Without it, the plain read returns
    // "Original" at once and the patch blocks later on its UPDATE, so the audit row describes a
    // change from a name the row no longer had. Either way SOME backend ends up waiting on the
    // lock, which is what `waitForLockWaiter` observes; a fixed sleep here passed locally and failed
    // on CI, where the patch reached the row before the holder had locked it.
    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${agentId} FOR UPDATE`;
      locked();
      await held;
      await tx.user.update({
        where: { id: agentId },
        data: { name: "Renamed by holder" },
      });
    });
    await holderHasLock;
    const patch = inOrganization(1n, () =>
      updateAgent(
        agentId,
        admin.id,
        { name: "Renamed by patch" },
        { id: admin.id, via: "SYSTEM" },
      ),
    );
    patch.catch(() => undefined);
    await waitForLockWaiter();
    release();
    await holder;
    expect((await patch)?.name).toBe("Renamed by patch");

    const rows = await prisma.activity.findMany({
      where: { action: "agent.updated" },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.before).toEqual({ name: "Renamed by holder" });
    expect(rows[0]?.after).toEqual({ name: "Renamed by patch" });
  });

  test("a patch that changes nothing records nothing: same name, empty patch, deactivating twice", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const created = await json(
      "/api/v1/agents",
      "POST",
      { handle: "noop-bot", name: "Bot" },
      withCookie(cookie),
    );
    const agent = (await created.json()) as { id: string };
    const patch = (body: Record<string, unknown>) =>
      json(`/api/v1/agents/${agent.id}`, "PATCH", body, withCookie(cookie));

    // NOTE: every one of these answers 200 with the current state; only two of them change it.
    for (const body of [
      { name: "Bot" },
      {},
      { deactivated: true },
      { deactivated: true },
      { name: "Bot 2" },
      { deactivated: false, name: "Bot 2" },
    ]) {
      expect((await patch(body)).status).toBe(200);
    }

    const rows = await prisma.activity.findMany({
      where: { action: "agent.updated" },
      orderBy: { id: "asc" },
    });
    expect(rows.map((r) => Object.keys(r.after as object))).toEqual([
      ["deactivatedAt"],
      ["name"],
      ["deactivatedAt"],
    ]);
    expect(rows[1]?.before).toEqual({ name: "Bot" });
    expect(rows[1]?.after).toEqual({ name: "Bot 2" });
  });

  test("a cursor past the signed-bigint ceiling is a 422; the ceiling itself is a valid cursor", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);

    // NOTE: 19 digits pass the schema's pattern; without the range check this reached Postgres as
    // a bigint parameter and came back as a 500.
    const tooBig = await api("/api/v1/changes?since=9999999999999999999", {
      headers: withCookie(cookie),
    });
    expect(tooBig.status).toBe(422);
    expect(((await tooBig.json()) as { error: string }).error).toContain(
      "since",
    );

    // REGRESSION: `ID_PATTERN` used to cap the SHAPE at 19 digits, so a 20-digit cursor failed the
    // schema itself and answered 422 for a reason indistinguishable, at the wire, from a genuinely
    // out-of-range cursor: it still has to be a 422, but now via the same range check as every
    // other out-of-range cursor, not a schema shape rejection with one fewer digit of headroom
    // than a real overflow needs.
    const wayTooBig = await api("/api/v1/changes?since=99999999999999999999", {
      headers: withCookie(cookie),
    });
    expect(wayTooBig.status).toBe(422);
    expect(((await wayTooBig.json()) as { error: string }).error).toContain(
      "since",
    );

    const atCeiling = await changes(
      `?since=${MAX_BIGINT_ID}`,
      withCookie(cookie),
    );
    expect(atCeiling.status).toBe(200);
    expect(atCeiling.data).toEqual([]);
    expect(atCeiling.nextCursor).toBe(MAX_BIGINT_ID.toString());
  });

  test("limit is bounded: 501 is refused, 500 and 1 are accepted", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);

    // NOTE: `1.5` passed `t.Numeric` and reached Prisma's `take`, which refuses a fraction: a 500
    // for a request that had passed validation.
    for (const bad of ["501", "1.5", "0"]) {
      const res = await api(`/api/v1/changes?limit=${bad}`, {
        headers: withCookie(cookie),
      });
      expect(`limit=${bad}: ${res.status}`).toBe(`limit=${bad}: 422`);
    }
    for (const limit of [1, 500]) {
      const res = await api(`/api/v1/changes?limit=${limit}`, {
        headers: withCookie(cookie),
      });
      expect(`limit=${limit}: ${res.status}`).toBe(`limit=${limit}: 200`);
    }
  });

  test("entityType filters, and a cursor past the end echoes itself with no rows", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    await createKeyByCookie(cookie, { name: "laptop", scopes: ["read"] });
    // NOTE: a REAL task, not a synthetic `entityId` naming a row that never existed: the task
    // predicate asks whether the row exists in a project the reader sees (see `taskVisibleSql` in
    // tasks.service.ts), so an id with no row at all reads as hidden, exactly
    // like a genuinely private one. That is harmless in production (a task row always exists once
    // written, deletion here is soft), but a fabricated id in a test is indistinguishable from a
    // task this viewer cannot see, and previously only passed because the OLD resolver queried for
    // HIDDEN tasks instead of visible ones, so a nonexistent id could never appear in its result.
    const project = await createProject(withCookie(cookie), { title: "P" });
    await createTask(withCookie(cookie), { title: "t", projectId: project.id });
    await ageChanges();

    const users = await changes("?since=0&entityType=USER", withCookie(cookie));
    expect(users.data.map((c) => c.entityType)).toEqual(["USER"]);

    const tasks = await changes("?since=0&entityType=TASK", withCookie(cookie));
    // NOTE: creating a task also auto-subscribes its author (`AUTHOR` reason), which records its
    // own `subscription.added` on the same TASK entity right after `task.created`.
    expect(tasks.data.map((c) => c.action)).toEqual([
      "task.created",
      "subscription.added",
    ]);

    const past = await changes("?since=99999", withCookie(cookie));
    expect(past.data).toEqual([]);
    expect(past.nextCursor).toBe("99999");
  });

  test("the feed needs a credential and the read scope, nothing more", async () => {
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

    const anonymous = await api("/api/v1/changes");
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe(bearerChallenge());

    const withReadKey = await api("/api/v1/changes", {
      headers: withBearer(readOnly.token),
    });
    expect(withReadKey.status).toBe(200);
  });

  test("a mutation that fails after the activity is recorded leaves neither row", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });

    const boom = new Error("forced failure after recordActivity");
    const attempt = prisma.$transaction(async (tx) => {
      await tx.apiKey.create({
        data: {
          orgId: 1n,
          userId: admin.id,
          createdByUserId: admin.id,
          name: "doomed",
          tokenHash: "f".repeat(64),
          prefix: "fzp_doomed00",
          scopes: ["read"],
        },
      });
      await recordActivity(tx, {
        orgId: 1n,
        entityType: "USER",
        entityId: admin.id,
        actorId: admin.id,
        actorVia: "WEB",
        action: "api_key.created",
      });
      throw boom;
    });

    expect(attempt).rejects.toThrow("forced failure after recordActivity");
    await attempt.catch(() => undefined);

    // NOTE: the invariant the whole design rests on: no mutation without its activity, and no
    // activity without its mutation. One transaction is what makes both true at once.
    expect(await prisma.apiKey.count()).toBe(0);
    expect(await prisma.activity.count()).toBe(0);
  });

  test("a refused mutation records nothing", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const user = await createHuman({ email: "ana@example.com", handle: "ana" });
    const adminCookie = await sessionCookieFor(admin);
    const userCookie = await sessionCookieFor(user);

    const adminAgent = await defaultAgentOf(admin.id);
    const userAgent = await defaultAgentOf(user.id);
    await json(
      "/api/v1/agents",
      "POST",
      { handle: "ops-bot", name: "Ops" },
      withCookie(adminCookie),
    );
    const duplicate = await json(
      "/api/v1/agents",
      "POST",
      { handle: "ops-bot", name: "Outro" },
      withCookie(adminCookie),
    );
    expect(duplicate.status).toBe(409);
    // NOTE: a USER asking for an admin key on their own agent, and an admin key with no expiry, are
    // both refused, and neither leaves a line in the feed.
    const forbidden = await json(
      `/api/v1/agents/${userAgent.id}/api-keys`,
      "POST",
      {
        name: "nao-vai",
        scopes: ["admin"],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      withCookie(userCookie),
    );
    expect(forbidden.status).toBe(403);
    const noExpiry = await json(
      `/api/v1/agents/${adminAgent.id}/api-keys`,
      "POST",
      { name: "sem-validade", scopes: ["admin"] },
      withCookie(adminCookie),
    );
    expect(noExpiry.status).toBe(422);
    const invalid = await json(
      `/api/v1/agents/${adminAgent.id}/api-keys`,
      "POST",
      { name: "", scopes: [] },
      withCookie(adminCookie),
    );
    expect(invalid.status).toBe(422);
    await ageChanges();

    const feed = await changes("?since=0", withCookie(adminCookie));
    expect(feed.data.map((c) => c.action)).toEqual(["agent.created"]);
  });

  test("a key an owner mints for their agent is recorded on the agent, by the owner", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    const created = await json(
      "/api/v1/agents",
      "POST",
      { handle: "idem-bot", name: "Idem" },
      withCookie(cookie),
    );
    const agent = (await created.json()) as { id: string };
    const minted = await json(
      `/api/v1/agents/${agent.id}/api-keys`,
      "POST",
      { name: "prod", scopes: ["read"] },
      withCookie(cookie),
    );
    expect(minted.status).toBe(201);
    const key = (await minted.json()) as { id: string; prefix: string };
    await ageChanges();

    const feed = await changes("?since=0&entityType=USER", withCookie(cookie));
    const keyCreated = feed.data.filter((c) => c.action === "api_key.created");
    expect(keyCreated).toHaveLength(1);
    // NOTE: the entity is whose key it is; the actor is who minted it. Collapsing the two would
    // lose exactly the fact an audit trail is for.
    expect(keyCreated[0]?.entityId).toBe(agent.id);
    expect(keyCreated[0]?.actor?.handle).toBe("admin");
    expect(keyCreated[0]?.meta?.prefix).toBe(key.prefix);
  });

  test("a direct write of the same activity twice is still two rows, ordered by id", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    await inOrganization(1n, () =>
      createApiKey({
        orgId: 1n,
        userId: admin.id,
        createdByUserId: admin.id,
        name: "one",
        scopes: ["read"],
        expiresAt: null,
        actorId: admin.id,
        actorVia: "SYSTEM",
      }),
    );
    await inOrganization(1n, () =>
      createApiKey({
        orgId: 1n,
        userId: admin.id,
        createdByUserId: admin.id,
        name: "two",
        scopes: ["read"],
        expiresAt: null,
        actorId: admin.id,
        actorVia: "SYSTEM",
      }),
    );
    await ageChanges();

    const feed = await changes("?since=0", withCookie(cookie));
    expect(feed.data).toHaveLength(2);
    expect(Number(feed.data[1]?.id)).toBeGreaterThan(Number(feed.data[0]?.id));
    expect(feed.data.every((c) => c.via === "SYSTEM")).toBe(true);
  });
});
