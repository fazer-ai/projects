import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import pg from "pg";
import {
  ACCESS_TOKEN_PREFIX,
  issueAccessToken,
} from "@/api/features/mcp/oauth/tokens";
import { chargeRequestBudget } from "@/api/features/usage/budget-request";
import {
  foldRequestWindows,
  purgeOldUsage,
} from "@/api/features/usage/request-budget";
import { requestBudgetMiddleware } from "@/api/middlewares/request-budget";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { rpc, toolData } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createAgentFor,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#697 and #804 (docs/saas.md, section 4). The request budget, one per person:
// counted per organization and person across replicas in the UNLOGGED windows, every credential of
// one person's agents summed and nobody else's, a 429 with `Retry-After` before any work, the tool
// error on MCP, the export and browser sessions outside it, the fold into each person's days and the
// usage the screen reads.

const original = config.limits.agentRequestsPerMinPerPerson;

async function clearCounters() {
  await prisma.$executeRaw`DELETE FROM request_windows`;
  await prisma.$executeRaw`DELETE FROM request_usage_daily`;
}

async function agentToken(
  email: string,
  handle: string,
  orgRole: "owner" | "admin" | "member" = "owner",
) {
  const person = await createHuman({ email, handle, orgRole });
  const cookie = await sessionCookieFor(person);
  const { token } = await createKeyByCookie(cookie, {
    name: "budget",
    scopes: ["read", "write"],
  });
  return { person, cookie, token };
}

async function windowsOf(orgId: bigint, personId?: bigint) {
  return prisma.$queryRaw<
    Array<{
      user_id: bigint;
      window_start: Date;
      count: number;
      refused: number;
    }>
  >`SELECT user_id, window_start, count, refused FROM request_windows WHERE org_id = ${orgId} AND (${personId ?? null}::bigint IS NULL OR user_id = ${personId ?? null}::bigint) ORDER BY window_start`;
}

async function totals(orgId: bigint, personId?: bigint) {
  const windows = await windowsOf(orgId, personId);
  return {
    count: windows.reduce((sum, w) => sum + w.count, 0),
    refused: windows.reduce((sum, w) => sum + w.refused, 0),
  };
}

// NOTE: one process of the app, charging one person `requests` times at once.
function replica(
  orgId: bigint,
  personId: bigint,
  requests: number,
  budget: number,
) {
  const child = Bun.spawn(
    [
      "bun",
      "integration-tests/helpers/charge-budget.ts",
      orgId.toString(),
      personId.toString(),
      String(requests),
    ],
    {
      cwd: `${import.meta.dir}/..`,
      env: {
        ...process.env,
        AGENT_REQUESTS_PER_MIN_PER_PERSON: String(budget),
        JOBS_ENABLED: "false",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return (async () => {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(`replica exited ${code}: ${err}`);
    return JSON.parse(out.trim().split("\n").at(-1) as string) as {
      counted: number;
      admitted: number;
      refused: number;
    };
  })();
}

describeIntegration("the request budget per person", () => {
  beforeEach(async () => {
    await clearCounters();
    config.limits.agentRequestsPerMinPerPerson = original;
  });
  afterEach(async () => {
    config.limits.agentRequestsPerMinPerPerson = original;
    await clearCounters();
    await dropOtherOrganizations();
  });

  test("two replicas on one database share one person's budget: together they let through no more than it", async () => {
    const budget = 20;
    const person = 900_001n;
    const [a, b] = await Promise.all([
      replica(1n, person, 30, budget),
      replica(1n, person, 30, budget),
    ]);
    expect(a.counted + b.counted).toBe(60);
    const windows = await windowsOf(1n);
    const counted = windows.reduce((sum, w) => sum + w.count, 0);
    const refused = windows.reduce((sum, w) => sum + w.refused, 0);
    expect(counted).toBe(60);
    // NOTE: the refusals each replica answered are the ones written, decided in the same statement.
    expect(refused).toBe(a.refused + b.refused);
    if (windows.length === 1) {
      expect(a.admitted + b.admitted).toBe(budget);
    } else {
      // NOTE: a run that crossed a minute: the refused requests of the first minute weigh on the
      // second, so the two together still let through no more than the budget.
      expect(a.admitted + b.admitted).toBeLessThanOrEqual(budget);
    }
  });

  test("with the budget spent, a write is a 429 with Retry-After and the agent's back-off, and does nothing", async () => {
    const { token } = await agentToken("ana@example.com", "ana");
    config.limits.agentRequestsPerMinPerPerson = 2;
    for (let i = 0; i < 2; i++) {
      const read = await api("/api/v1/me", { headers: withBearer(token) });
      expect(read.status).toBe(200);
    }
    const before = await prisma.project.count();
    const write = await json(
      "/api/v1/projects",
      "POST",
      { title: "Nunca criado" },
      withBearer(token),
    );
    expect(write.status).toBe(429);
    const retryAfter = Number(write.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(120);
    // NOTE: the person's budget alone, not joined with the per-key limiter's own headers.
    expect(write.headers.get("ratelimit-limit")).toBe("2");
    expect(write.headers.get("ratelimit-remaining")).toBe("0");
    expect(write.headers.get("ratelimit-reset")).toBe(String(retryAfter));
    const body = (await write.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      code: "request_budget_exceeded",
      retryAfterSeconds: retryAfter,
      limitPerMinute: 2,
    });
    expect(String(body.error)).toContain(String(retryAfter));
    expect(String(body.hint)).toContain("/api/v1/changes");
    expect(await prisma.project.count()).toBe(before);
    expect(await totals(1n)).toEqual({ count: 3, refused: 1 });
  });

  // NOTE: the sliding window: a minute at the budget weighs on the next one, so the first request of a
  // new minute is not handed a whole fresh budget (section 4.3). With a previous minute this large the
  // estimate stays over the budget for all but the last millisecond of the current one.
  test("a spent previous minute still refuses the first request of the next", async () => {
    const { person, token } = await agentToken("joao@example.com", "joao");
    config.limits.agentRequestsPerMinPerPerson = 10;
    await prisma.$executeRaw`
      INSERT INTO request_windows (org_id, user_id, window_start, count, refused)
      VALUES (1, ${person.id}, date_trunc('minute', now()) - interval '1 minute', 10000000, 0)
    `;
    const res = await api("/api/v1/me", { headers: withBearer(token) });
    expect(res.status).toBe(429);
    // NOTE: and the refusal is recorded on the new minute's row, decided by the same weighting.
    const second = await api("/api/v1/me", { headers: withBearer(token) });
    expect(second.status).toBe(429);
    expect((await totals(1n)).refused).toBe(2);
  });

  test("the browser session never counts, and leaves the agents' budget whole", async () => {
    const { cookie, token } = await agentToken("bia@example.com", "bia");
    config.limits.agentRequestsPerMinPerPerson = 1;
    for (let i = 0; i < 3; i++) {
      const res = await api("/api/v1/me", { headers: withCookie(cookie) });
      expect(res.status).toBe(200);
    }
    expect(await windowsOf(1n)).toEqual([]);
    const agent = await api("/api/v1/me", { headers: withBearer(token) });
    expect(agent.status).toBe(200);
  });

  test("an unknown key is not counted against anyone", async () => {
    config.limits.agentRequestsPerMinPerPerson = 1;
    const res = await api("/api/v1/me", {
      headers: withBearer("fzp_desconhecida_0000000000000000"),
    });
    expect(res.status).toBe(401);
    expect(await windowsOf(1n)).toEqual([]);
  });

  test("without a budget nothing is counted", async () => {
    const { token } = await agentToken("caio@example.com", "caio");
    config.limits.agentRequestsPerMinPerPerson = null;
    const res = await api("/api/v1/me", { headers: withBearer(token) });
    expect(res.status).toBe(200);
    expect(await windowsOf(1n)).toEqual([]);
  });

  test("without a budget an OAuth token is not even looked up for it", async () => {
    // NOTE: every statement any client sends goes through `pg.Client#query`; an OAuth-shaped bearer
    // makes the budget read whose token it is, unless there is no budget to charge.
    const originalQuery = pg.Client.prototype.query;
    const seen: unknown[] = [];
    const request = new Request("http://localhost/api/v1/me", {
      headers: withBearer(`${ACCESS_TOKEN_PREFIX}desconhecido_0000000000`),
    });
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      seen.push(args[0]);
      return (originalQuery as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof pg.Client.prototype.query;
    try {
      config.limits.agentRequestsPerMinPerPerson = null;
      expect(await chargeRequestBudget(request, "REST")).toEqual({
        counted: false,
      });
      expect(seen).toEqual([]);
      config.limits.agentRequestsPerMinPerPerson = 5;
      await chargeRequestBudget(request, "REST");
      expect(seen.length).toBeGreaterThan(0);
    } finally {
      pg.Client.prototype.query = originalQuery;
    }
  });

  test("a person's budget in one organization is not spent by the same person in another", async () => {
    const { person, token } = await agentToken("dani@example.com", "dani");
    const other = await openOrganization();
    config.limits.agentRequestsPerMinPerPerson = 1;
    await prisma.$executeRaw`
      INSERT INTO request_windows (org_id, user_id, window_start, count, refused)
      VALUES (${other.id}, ${person.id}, date_trunc('minute', now()), 50, 49)
    `;
    const res = await api("/api/v1/me", { headers: withBearer(token) });
    expect(res.status).toBe(200);
  });

  // NOTE: the export routes are not in this release (docs/portability.md, P6); the exemption is a path
  // rule, so it is proven on the middleware with stand-in routes at the export's real paths.
  test("with the budget spent, the export and its download still answer, and a write next to them is refused", async () => {
    const { token } = await agentToken("edu@example.com", "edu");
    config.limits.agentRequestsPerMinPerPerson = 1;
    const probe = new Elysia()
      .use(requestBudgetMiddleware)
      .post("/api/v1/exports", () => ({ ok: "export" }))
      .get("/api/v1/exports/:id/download", () => ({ ok: "download" }))
      .post("/api/v1/tasks", () => ({ ok: "write" }));
    const call = (path: string, method: string) =>
      probe.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers: withBearer(token),
        }),
      );
    expect((await call("/api/v1/tasks", "POST")).status).toBe(200);
    expect((await call("/api/v1/tasks", "POST")).status).toBe(429);
    expect((await call("/api/v1/exports", "POST")).status).toBe(200);
    expect((await call("/api/v1/exports/", "POST")).status).toBe(200);
    expect((await call("/api/v1/exports/7/download", "GET")).status).toBe(200);
    expect(await totals(1n)).toEqual({ count: 2, refused: 1 });
  });

  test("on MCP, a tool call over the budget is a tool error with the same sentence and the seconds, and the handshake a 429", async () => {
    const { token } = await agentToken("fabi@example.com", "fabi");
    config.limits.agentRequestsPerMinPerPerson = 1;
    const first = await rpc(token, "tools/call", {
      name: "whoami",
      arguments: {},
    });
    expect(first.status).toBe(200);
    expect((first.body.result as { isError?: boolean }).isError).toBeFalsy();
    const refused = await rpc(token, "tools/call", {
      name: "project_create",
      arguments: { title: "Nunca criado" },
    });
    expect(refused.status).toBe(200);
    const result = refused.body.result as {
      isError: boolean;
      structuredContent: Record<string, unknown>;
    };
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      code: "request_budget_exceeded",
      limitPerMinute: 1,
    });
    const seconds = result.structuredContent.retryAfterSeconds as number;
    expect(seconds).toBeGreaterThanOrEqual(1);
    expect(String(result.structuredContent.message)).toContain(String(seconds));
    expect(
      await prisma.project.count({ where: { title: "Nunca criado" } }),
    ).toBe(0);
    const list = await rpc(token, "tools/list");
    expect(list.status).toBe(429);
    expect(list.body).toMatchObject({ code: "request_budget_exceeded" });
  });

  test("the fold moves every window a minute closed into its day, keeps the last two, and the usage shows today's", async () => {
    const { person, cookie, token } = await agentToken(
      "gil@example.com",
      "gil",
    );
    const other = await createHuman({
      email: "gil-colega@example.com",
      handle: "gilcolega",
      name: "Colega",
    });
    config.limits.agentRequestsPerMinPerPerson = 100;
    // NOTE: one instant for the whole test, the database's, so no minute turns under it.
    const [row] = await prisma.$queryRaw<Array<{ minute: Date }>>`
      SELECT date_trunc('minute', now()) AS minute`;
    const minute = row?.minute as Date;
    const at = new Date(minute.getTime() + 30_000);
    await prisma.$executeRaw`
      INSERT INTO request_windows (org_id, user_id, window_start, count, refused) VALUES
        (1, ${person.id}, ${minute}::timestamptz - interval '5 minutes', 7, 2),
        (1, ${person.id}, ${minute}::timestamptz - interval '3 minutes', 5, 1),
        (1, ${person.id}, ${minute}::timestamptz - interval '1 minute', 4, 0),
        (1, ${other.id}, ${minute}::timestamptz - interval '4 minutes', 3, 3)
    `;
    await prisma.$executeRaw`
      INSERT INTO request_usage_daily (org_id, user_id, day, requests, refused)
      VALUES (1, ${person.id}, (${minute}::timestamptz AT TIME ZONE 'UTC')::date, 10, 3),
             (1, ${person.id}, (now() AT TIME ZONE 'UTC')::date - 401, 9, 9)
    `;
    // NOTE: the minute five ago may fall on yesterday (UTC); either way its day is the window's.
    await foldRequestWindows(at);
    expect((await windowsOf(1n)).map((w) => w.count)).toEqual([4]);
    const folded = (userId: bigint) =>
      prisma.$queryRaw<
        Array<{ requests: bigint; refused: bigint }>
      >`SELECT sum(requests)::bigint AS requests, sum(refused)::bigint AS refused FROM request_usage_daily WHERE org_id = 1 AND user_id = ${userId} AND day > (now() AT TIME ZONE 'UTC')::date - 3`;
    expect((await folded(person.id))[0]).toEqual({
      requests: 22n,
      refused: 6n,
    });
    // NOTE: each person's windows fold into their own days.
    expect((await folded(other.id))[0]).toEqual({ requests: 3n, refused: 3n });
    // NOTE: folding again counts nothing twice.
    await foldRequestWindows(at);
    expect((await folded(person.id))[0]).toEqual({
      requests: 22n,
      refused: 6n,
    });
    expect(await purgeOldUsage()).toBe(1);

    const res = await api("/api/v1/organization/usage", {
      headers: withBearer(token),
    });
    expect(res.status).toBe(200);
    const usage = (await res.json()) as {
      requests: {
        perMinutePerPerson: number;
        days: Array<{ day: string; requests: number; refused: number }>;
        people: Array<{
          id: string;
          handle: string;
          requests: number;
          refused: number;
          refusedDays: number;
        }> | null;
      };
      seats: { occupied: number; reserved: number; allowed: number | null };
      agents: { highestPerPerson: number; allowedPerPerson: number };
    };
    expect(usage.requests.perMinutePerPerson).toBe(100);
    expect(usage.requests.days).toHaveLength(30);
    const total = usage.requests.days.reduce((s, d) => s + d.requests, 0);
    // NOTE: the 22 folded, the 4 of the minute before and this request's own; the colleague's 3 are
    // not the caller's.
    expect(total).toBe(27);
    // NOTE: the owner's key, without the admin scope, sees the list too: the person's role decides.
    expect(usage.requests.people?.map((p) => p.handle)).toEqual([
      "gil",
      "gilcolega",
    ]);
    // NOTE: the owner's session sees everyone, most requests first; the session itself never counts.
    const asOwner = (await (
      await api("/api/v1/organization/usage", { headers: withCookie(cookie) })
    ).json()) as typeof usage;
    expect(
      asOwner.requests.people?.map((p) => [p.handle, p.requests, p.refused]),
    ).toEqual([
      ["gil", 27, 6],
      ["gilcolega", 3, 3],
    ]);
    expect(asOwner.requests.people?.[1]?.refusedDays).toBe(1);
    expect(usage.seats).toEqual({ occupied: 2, reserved: 0, allowed: null });
    expect(usage.agents.highestPerPerson).toBe(1);
  });

  test("an agent reads the same usage over MCP, with the budget and its own calls counted", async () => {
    const { token } = await agentToken("hugo@example.com", "hugo");
    config.limits.agentRequestsPerMinPerPerson = 50;
    const viaMcp = await toolData<{
      requests: {
        perMinutePerPerson: number;
        days: Array<{ requests: number; refused: number }>;
      };
    }>(token, "organization_usage");
    expect(viaMcp.requests.perMinutePerPerson).toBe(50);
    expect(viaMcp.requests.days.reduce((s, d) => s + d.requests, 0)).toBe(1);
    const res = await api("/api/v1/organization/usage", {
      headers: withBearer(token),
    });
    const viaRest = (await res.json()) as typeof viaMcp;
    expect(viaRest.requests.days.reduce((s, d) => s + d.requests, 0)).toBe(2);
    expect({ ...viaRest, requests: null }).toEqual({
      ...viaMcp,
      requests: null,
    });
  });

  test("an OAuth token counts against its owner's budget on the resource it was minted for, and not where it is refused", async () => {
    const { person, token: key } = await agentToken("iara@example.com", "iara");
    const agent = await defaultAgentOf(person.id);
    const client = await prisma.mcpOAuthClient.create({
      data: {
        clientId: "budget-client",
        name: "Budget",
        redirectUris: ["http://localhost/cb"],
      },
    });
    try {
      const mint = async (resource: "REST" | "MCP") =>
        (
          await issueAccessToken(prisma, {
            clientId: client.clientId,
            agentId: agent.id,
            orgId: 1n,
            scopes: ["read"],
            resource,
            notAfter: new Date(Date.now() + 3_600_000),
          })
        ).token;
      const rest = await mint("REST");
      const mcp = await mint("MCP");
      config.limits.agentRequestsPerMinPerPerson = 1;
      expect(
        (await api("/api/v1/me", { headers: withBearer(rest) })).status,
      ).toBe(200);
      // NOTE: a token of the MCP resource on REST is an unknown credential there: refused, not counted.
      expect(
        (await api("/api/v1/me", { headers: withBearer(mcp) })).status,
      ).toBe(401);
      expect(await totals(1n)).toEqual({ count: 1, refused: 0 });
      const refused = await api("/api/v1/me", { headers: withBearer(rest) });
      expect(refused.status).toBe(429);
      expect(await totals(1n)).toEqual({ count: 2, refused: 1 });
      // NOTE: the person's API key and OAuth token spend the same budget: the key is refused too.
      const keyed = await api("/api/v1/me", { headers: withBearer(key) });
      expect(keyed.status).toBe(429);
      expect(await totals(1n, person.id)).toEqual({ count: 3, refused: 2 });
    } finally {
      await prisma.mcpOAuthClient.delete({ where: { id: client.id } });
    }
  });

  test("one person's batch spends that person's budget and leaves another person's agent served", async () => {
    const ana = await agentToken("lote@example.com", "lote");
    const bruno = await agentToken("bruno@example.com", "bruno", "member");
    config.limits.agentRequestsPerMinPerPerson = 3;
    for (let i = 0; i < 3; i++) {
      expect(
        (await api("/api/v1/me", { headers: withBearer(ana.token) })).status,
      ).toBe(200);
    }
    expect(
      (await api("/api/v1/me", { headers: withBearer(ana.token) })).status,
    ).toBe(429);
    for (let i = 0; i < 3; i++) {
      expect(
        (await api("/api/v1/me", { headers: withBearer(bruno.token) })).status,
      ).toBe(200);
    }
    expect(await totals(1n, ana.person.id)).toEqual({ count: 4, refused: 1 });
    expect(await totals(1n, bruno.person.id)).toEqual({
      count: 3,
      refused: 0,
    });
  });

  test("the keys of two agents of the same person spend one budget, counted under the person", async () => {
    const { person, cookie, token } = await agentToken(
      "duas@example.com",
      "duas",
    );
    const second = await createAgentFor(person.id, { handle: "duas-lote" });
    const { token: secondToken } = await createKeyByCookie(
      cookie,
      { name: "lote", scopes: ["read"] },
      second.id,
    );
    config.limits.agentRequestsPerMinPerPerson = 2;
    expect(
      (await api("/api/v1/me", { headers: withBearer(token) })).status,
    ).toBe(200);
    expect(
      (await api("/api/v1/me", { headers: withBearer(secondToken) })).status,
    ).toBe(200);
    expect(
      (await api("/api/v1/me", { headers: withBearer(token) })).status,
    ).toBe(429);
    // NOTE: the windows name the person, never an agent.
    const windows = await windowsOf(1n);
    expect(windows.map((w) => w.user_id)).toEqual([person.id]);
    expect(await totals(1n, person.id)).toEqual({ count: 3, refused: 1 });
  });

  test("a usage read by a member shows only the member's own requests", async () => {
    const owner = await agentToken("dona@example.com", "dona");
    const member = await agentToken("membro@example.com", "membro", "member");
    config.limits.agentRequestsPerMinPerPerson = 100;
    await api("/api/v1/me", { headers: withBearer(owner.token) });
    await api("/api/v1/me", { headers: withBearer(owner.token) });
    const res = await api("/api/v1/organization/usage", {
      headers: withCookie(member.cookie),
    });
    expect(res.status).toBe(200);
    const usage = (await res.json()) as {
      requests: { days: Array<{ requests: number }>; people: unknown };
    };
    expect(usage.requests.people).toBeNull();
    expect(usage.requests.days.reduce((s, d) => s + d.requests, 0)).toBe(0);
    // NOTE: and the member's own agent, whose key reads as the member.
    const viaKey = (await (
      await api("/api/v1/organization/usage", {
        headers: withBearer(member.token),
      })
    ).json()) as typeof usage;
    expect(viaKey.requests.people).toBeNull();
  });

  test("an OAuth token whose agent was deactivated is not counted, and goes on to its 401", async () => {
    const { person } = await agentToken("desligado@example.com", "desligado");
    const agent = await createAgentFor(person.id, { handle: "desligado-bot" });
    const client = await prisma.mcpOAuthClient.create({
      data: {
        clientId: "budget-deactivated",
        name: "Budget",
        redirectUris: ["http://localhost/cb"],
      },
    });
    try {
      const { token } = await issueAccessToken(prisma, {
        clientId: client.clientId,
        agentId: agent.id,
        orgId: 1n,
        scopes: ["read"],
        resource: "REST",
        notAfter: new Date(Date.now() + 3_600_000),
      });
      config.limits.agentRequestsPerMinPerPerson = 5;
      await prisma.user.update({
        where: { id: agent.id },
        data: { deactivatedAt: new Date() },
      });
      const res = await api("/api/v1/me", { headers: withBearer(token) });
      expect(res.status).toBe(401);
      expect(await windowsOf(1n)).toEqual([]);
    } finally {
      await prisma.mcpOAuthClient.delete({ where: { id: client.id } });
    }
  });

  test("the usage counts an open invite as a reserved seat, and an expired one as nothing", async () => {
    const { person, cookie } = await agentToken(
      "convida@example.com",
      "convida",
    );
    const invite = (email: string, expiresAt: Date) =>
      prisma.organizationInvite.create({
        data: {
          orgId: 1n,
          email,
          role: "member",
          tokenHash: new Bun.CryptoHasher("sha256").update(email).digest("hex"),
          invitedById: person.id,
          expiresAt,
        },
      });
    await invite("aberto@example.com", new Date(Date.now() + 86_400_000));
    await invite("vencido@example.com", new Date(Date.now() - 1_000));
    const res = await api("/api/v1/organization/usage", {
      headers: withCookie(cookie),
    });
    const usage = (await res.json()) as {
      seats: { occupied: number; reserved: number };
    };
    expect(usage.seats).toMatchObject({ occupied: 1, reserved: 1 });
  });
});
