import { afterEach, expect, test } from "bun:test";
import pg from "pg";
import { createAgent } from "@/api/features/core/principals/principals.service";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";
import {
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#694 (docs/saas.md, section 3.5). A person may have at most
// `AGENTS_PER_PERSON_MAX` live agents (10 by default), the default agent included; one more is a 409
// `agent_limit`, whether by a creation or a reactivation.

const saved = config.limits.agentsPerPerson;
afterEach(() => {
  config.limits.agentsPerPerson = saved;
});

async function person(handle: string) {
  const user = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: handle,
  });
  return { id: user.id, headers: withCookie(await sessionCookieFor(user)) };
}

const create = (headers: Record<string, string>, handle: string) =>
  json("/api/v1/agents", "POST", { handle, name: handle }, headers);

const setActive = (
  headers: Record<string, string>,
  id: string,
  active: boolean,
) => json(`/api/v1/agents/${id}`, "PATCH", { deactivated: !active }, headers);

async function liveAgents(ownerId: bigint) {
  return prisma.user.count({
    where: { kind: "AGENT", ownerId, deactivatedAt: null },
  });
}

describeIntegration("agents per person", () => {
  test("the eleventh live agent is refused with 409 agent_limit; the tenth still goes in", async () => {
    const ana = await person("ana");
    // NOTE: the default agent is the first.
    expect(await liveAgents(ana.id)).toBe(1);
    for (let i = 2; i <= 10; i++) {
      expect((await create(ana.headers, `ana-bot-${i}`)).status).toBe(201);
    }
    const refused = await create(ana.headers, "ana-bot-11");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual(
      expect.objectContaining({ code: "agent_limit", limit: 10 }),
    );
    expect(await liveAgents(ana.id)).toBe(10);
    // NOTE: another person of the same organization is not held by Ana's agents.
    const lucas = await person("lucas");
    expect((await create(lucas.headers, "lucas-bot")).status).toBe(201);
  });

  test("deactivating frees a place; reactivating past the limit is refused like a creation", async () => {
    config.limits.agentsPerPerson = 3;
    const ana = await person("ana");
    const second = (await (await create(ana.headers, "ana-b")).json()) as {
      id: string;
    };
    const third = (await (await create(ana.headers, "ana-c")).json()) as {
      id: string;
    };
    expect((await create(ana.headers, "ana-d")).status).toBe(409);
    expect((await setActive(ana.headers, second.id, false)).status).toBe(200);
    expect((await create(ana.headers, "ana-d")).status).toBe(201);
    // NOTE: three live again (default, c, d): bringing b back would be the fourth.
    const back = await setActive(ana.headers, second.id, true);
    expect(back.status).toBe(409);
    expect(await back.json()).toEqual(
      expect.objectContaining({ code: "agent_limit", limit: 3 }),
    );
    expect(await liveAgents(ana.id)).toBe(3);
    // NOTE: a patch of a live agent that does not reactivate it is not held.
    expect((await setActive(ana.headers, third.id, true)).status).toBe(200);
  });

  test("a creation that races another for the last place waits for it and is refused, never one too many", async () => {
    config.limits.agentsPerPerson = 3;
    const ana = await person("ana");
    expect((await create(ana.headers, "ana-b")).status).toBe(201);
    // NOTE: the other creation takes the last place inside a transaction held open, so the race is
    // decided by the owner's row lock and not by timing: without it the request below counts two live
    // agents (the held insert is not committed yet) and goes in as a fourth.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let taken: () => void = () => {};
    const placeTaken = new Promise<void>((resolve) => {
      taken = resolve;
    });
    const other = prisma.$transaction(
      async (tx) => {
        await createAgent({
          handle: "ana-c",
          name: "ana-c",
          ownerId: ana.id,
          actorId: ana.id,
          actorVia: "WEB",
          client: tx,
        });
        taken();
        await held;
      },
      { timeout: 20_000 },
    );
    await placeTaken;
    const racing = create(ana.headers, "ana-d");
    const early = await Promise.race([
      racing.then(() => "answered"),
      Bun.sleep(500).then(() => "waiting"),
    ]);
    release();
    await other;
    expect(early).toBe("waiting");
    const refused = await racing;
    expect(refused.status).toBe(409);
    expect(await liveAgents(ana.id)).toBe(3);
  });

  // NOTE: fazer-ai/projects#1690. Issuing a key holds the owner and the agent by id (`holdIssuingSession`),
  // here in two steps, so the reactivation lands in between: taking the agent first, it deadlocks.
  test("a reactivation that crosses a key being issued waits for it, and both go through", async () => {
    const ana = await person("ana");
    const { id } = (await (await create(ana.headers, "ana-b")).json()) as {
      id: string;
    };
    expect((await setActive(ana.headers, id, false)).status).toBe(200);
    const issuer = new pg.Client({
      connectionString: process.env.MIGRATION_DATABASE_URL,
    });
    await issuer.connect();
    try {
      const hold = (user: string) =>
        issuer.query("SELECT 1 FROM users WHERE id = $1 FOR SHARE", [user]);
      await issuer.query("BEGIN");
      await hold(ana.id.toString());
      const { rows } = await issuer.query("SELECT pg_backend_pid() AS pid");
      const back = setActive(ana.headers, id, true);
      await until("the reactivation to wait", async () => {
        const [row] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
          `SELECT count(*) AS n FROM pg_stat_activity WHERE ${Number(rows[0].pid)} = ANY(pg_blocking_pids(pid))`,
        );
        return (row?.n ?? 0n) > 0n;
      });
      await hold(id);
      await issuer.query("COMMIT");
      expect((await back).status).toBe(200);
    } finally {
      await issuer.end();
    }
    expect(await liveAgents(ana.id)).toBe(2);
  });
});
