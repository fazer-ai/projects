import { afterAll, beforeAll, expect, test } from "bun:test";
import { hashPassword } from "@/api/features/auth/auth.service";
import {
  recordAccess,
  recordSignIn,
  resetAccessDedupeForTests,
  writeAccessRecord,
} from "@/api/features/core/access-records/access-records";
import {
  ACCESS_RECORDS_PURGE_KIND,
  purgeExpiredAccessRecords,
} from "@/api/features/core/access-records/access-records.jobs";
import { runPlanner } from "@/api/features/core/jobs/jobs.service";
import { registerAppJobs } from "@/api/jobs";
import { COOKIE_NAME } from "@/api/lib/auth";
import { backgroundSettled } from "@/api/lib/background";
import { runInOrganization } from "@/api/lib/org-context";
import { DEFAULT_ORGANIZATION_ID } from "@/shared/organizations";
import { eventsOf } from "@/tests/utils/error-events";
import {
  appPrisma,
  describeIntegration,
  prisma,
} from "@/tests/utils/integration-db";
import {
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#820 (docs/legal-records.md). Over a real listening server, because the
// address and the source port of an access come from the socket (`server.requestIP`), which
// `app.handle` has none of. The test client connects from loopback, a private peer, so under
// TRUST_PROXY=auto an X-Forwarded-For it sends is the proxy's word, as in production behind Traefik.

const { BunResponse, BunFetch: fetch } = globalThis;
const happyResponse = globalThis.Response;
const app = (await import("@/app")).default;
let base = "";
let server: { port: number; stop(force: boolean): void } | undefined;

beforeAll(() => {
  (globalThis as { Response: typeof Response }).Response = BunResponse;
  const listening = app.listen(0) as unknown as { server: typeof server };
  server = listening.server;
  if (!server?.port) throw new Error("Failed to start test server");
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  (globalThis as { Response: typeof Response }).Response = happyResponse;
});

const PASSWORD = "correct horse battery";

async function personWithPassword(email: string, handle: string) {
  const person = await createHuman({ email, handle });
  await prisma.user.update({
    where: { id: person.id },
    data: { passwordHash: await hashPassword(PASSWORD) },
  });
  return person;
}

async function login(email: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  const cookie = response.headers
    .get("set-cookie")
    ?.match(new RegExp(`${COOKIE_NAME}=[^;]+`))?.[0];
  return { status: response.status, cookie };
}

// NOTE: by address, not by id. No request waits for its record, so two requests in a row can write
// theirs in either order (fazer-ai/projects#669).
async function records() {
  await backgroundSettled();
  return prisma.$queryRaw<
    Array<{
      user_id: bigint;
      principal: string;
      org_id: bigint | null;
      ip: string;
      port: number | null;
      channel: string;
    }>
  >`SELECT user_id, principal::text AS principal, org_id, host(ip) AS ip, port, channel::text AS channel FROM access_records ORDER BY access_records.ip, id`;
}

describeIntegration("the Marco Civil access records", () => {
  test("a sign-in writes one record with the socket's address and port, and the session's use in the same hour writes none", async () => {
    resetAccessDedupeForTests();
    const ana = await personWithPassword("ana@example.com", "ana");
    const signIn = await login("ana@example.com");
    expect(signIn.status).toBe(200);
    for (let i = 0; i < 2; i++) {
      const me = await fetch(`${base}/api/v1/me`, {
        headers: { cookie: signIn.cookie as string },
      });
      expect(me.status).toBe(200);
    }
    const rows = await records();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: ana.id,
      principal: "HUMAN",
      org_id: null,
      ip: "127.0.0.1",
      channel: "web",
    });
    expect(rows[0]?.port).toBeGreaterThan(0);
  });

  test("a session's use of a cookie-only route from a new IP writes a record, once in the hour", async () => {
    resetAccessDedupeForTests();
    await personWithPassword("eva@example.com", "eva");
    const signIn = await login("eva@example.com", {
      "x-forwarded-for": "203.0.113.40",
    });
    expect(signIn.status).toBe(200);
    for (let i = 0; i < 2; i++) {
      const me = await fetch(`${base}/api/auth/me`, {
        headers: {
          cookie: signIn.cookie as string,
          "x-forwarded-for": "203.0.113.41",
        },
      });
      expect(me.status).toBe(200);
    }
    expect((await records()).map((row) => [row.ip, row.org_id])).toEqual([
      ["203.0.113.40", null],
      ["203.0.113.41", null],
    ]);
  });

  test("two sign-ins that got the same token both write: a sign-in is never deduped", async () => {
    resetAccessDedupeForTests();
    const request = new Request("http://localhost/api/auth/login", {
      headers: { "x-forwarded-for": "203.0.113.50" },
    });
    const peer = { requestIP: () => ({ address: "127.0.0.1", port: 50000 }) };
    await recordSignIn(5n, request, peer, "same-second-token");
    await recordSignIn(5n, request, peer, "same-second-token");
    expect(await records()).toHaveLength(2);
  });

  test("behind the proxy the forwarded address is recorded, with no port", async () => {
    resetAccessDedupeForTests();
    await personWithPassword("beto@example.com", "beto");
    const signIn = await login("beto@example.com", {
      "x-forwarded-for": "203.0.113.7",
    });
    expect(signIn.status).toBe(200);
    expect(await records()).toMatchObject([
      { ip: "203.0.113.7", port: null, channel: "web" },
    ]);
  });

  test("an agent's key writes once per IP in the hour on REST and on MCP, in its organization", async () => {
    resetAccessDedupeForTests();
    const carla = await createHuman({
      email: "carla@example.com",
      handle: "carla",
    });
    const { token } = await createKeyByCookie(await sessionCookieFor(carla), {
      name: "bot",
      scopes: ["read"],
    });
    const rest = (ip: string) =>
      fetch(`${base}/api/v1/me`, {
        headers: { authorization: `Bearer ${token}`, "x-forwarded-for": ip },
      });
    expect((await rest("198.51.100.1")).status).toBe(200);
    expect((await rest("198.51.100.1")).status).toBe(200);
    expect((await rest("198.51.100.2")).status).toBe(200);
    const mcp = await fetch(`${base}/api/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-forwarded-for": "198.51.100.3",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(200);
    const rows = await records();
    expect(rows.map((row) => [row.ip, row.channel, row.principal])).toEqual([
      ["198.51.100.1", "api", "AGENT"],
      ["198.51.100.2", "api", "AGENT"],
      ["198.51.100.3", "mcp", "AGENT"],
    ]);
    expect(rows.every((row) => row.org_id === DEFAULT_ORGANIZATION_ID)).toBe(
      true,
    );
  });

  test("a sign-in still answers when the record cannot be written, and the failed pair is tried again", async () => {
    resetAccessDedupeForTests();
    await personWithPassword("davi@example.com", "davi");
    await prisma.$executeRaw`ALTER TABLE access_records RENAME TO access_records_away`;
    try {
      expect((await login("davi@example.com")).status).toBe(200);
      await backgroundSettled();
    } finally {
      await prisma.$executeRaw`ALTER TABLE access_records_away RENAME TO access_records`;
    }
    expect(await records()).toHaveLength(0);
    const input = {
      userId: 1n,
      principal: "HUMAN" as const,
      orgId: null,
      ip: "203.0.113.9",
      port: null,
      channel: "web" as const,
      credential: "key:retry",
    };
    await recordAccess({ ...input, principal: "NOBODY" as never });
    await recordAccess(input);
    expect(await records()).toHaveLength(1);
  });

  // NOTE: fazer-ai/projects#1692. Nothing writes a sign-in's record again, and a key's next request does.
  test("a record that cannot be written is one event, and none for a key whose database was briefly away", async () => {
    resetAccessDedupeForTests();
    await personWithPassword("davi@example.com", "davi");
    const refuse = (code: string) =>
      prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION test_1692() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'private-row' USING ERRCODE = '${code}'; END $$`);
    await refuse("22000");
    await prisma.$executeRaw`
      CREATE TRIGGER test_1692 BEFORE INSERT ON access_records
      FOR EACH ROW EXECUTE FUNCTION test_1692()`;
    const input = {
      userId: 1n,
      principal: "HUMAN" as const,
      orgId: null,
      ip: "203.0.113.9",
      port: null,
      channel: "web" as const,
      credential: "key:1692",
    };
    const signIn = async () => {
      expect((await login("davi@example.com")).status).toBe(200);
      await backgroundSettled();
    };
    const one = [{ path: "access record" }];
    try {
      for (const [code, work, tags] of [
        ["22000", signIn, one],
        ["22000", () => recordAccess(input), one],
        ["57P01", signIn, one],
        ["57P01", () => recordAccess(input), []],
      ] as const) {
        await refuse(code);
        const events = await eventsOf(work);
        expect(events.map((event) => event.tags)).toEqual([...tags]);
        expect(JSON.stringify(events)).not.toMatch(/private-row|davi|203\.0/);
      }
    } finally {
      await prisma.$executeRaw`DROP FUNCTION test_1692() CASCADE`;
    }
  });

  test("the app role inserts a record and can neither read, change nor delete one", async () => {
    const now = new Date();
    await writeAccessRecord(
      {
        userId: 9n,
        principal: "HUMAN",
        orgId: DEFAULT_ORGANIZATION_ID,
        ip: "203.0.113.10",
        port: null,
        channel: "api",
        credential: "unused",
      },
      now,
    );
    const asApp = await runInOrganization(DEFAULT_ORGANIZATION_ID, null, () =>
      appPrisma.$transaction(async (tx) => ({
        seen: await tx.$queryRaw<
          Array<{ n: bigint }>
        >`SELECT count(*) AS n FROM access_records`,
        updated: await tx.$executeRaw`UPDATE access_records SET ip = '0.0.0.0'`,
        deleted: await tx.$executeRaw`DELETE FROM access_records`,
      })),
    );
    expect(asApp.seen[0]?.n).toBe(0n);
    expect(asApp.updated).toBe(0);
    expect(asApp.deleted).toBe(0);
    expect(await records()).toMatchObject([{ ip: "203.0.113.10" }]);
    // NOTE: and inside one organization it cannot write a record that names another.
    const foreign = await runInOrganization(
      DEFAULT_ORGANIZATION_ID,
      null,
      () =>
        appPrisma.$executeRaw`INSERT INTO access_records (user_id, principal, org_id, ip, channel) VALUES (1, 'HUMAN', 999, '203.0.113.11', 'api')`,
    ).then(
      () => "written",
      () => "refused",
    );
    expect(foreign).toBe("refused");
  });

  test("the purge deletes what is older than 6 months, to the second, and keeps the rest", async () => {
    const now = new Date("2026-11-17T12:00:00Z");
    await prisma.$executeRaw`INSERT INTO access_records (user_id, principal, ip, channel, occurred_at) VALUES
      (1, 'HUMAN', '203.0.113.20', 'web', '2026-05-17T11:59:59Z'),
      (1, 'HUMAN', '203.0.113.21', 'web', '2026-05-17T12:00:00Z'),
      (1, 'HUMAN', '203.0.113.22', 'web', '2026-11-17T11:00:00Z')`;
    // NOTE: in a session time zone with DST between the two dates the cutoff stays on the UTC
    // calendar: New York is on EDT in May and on EST in November, which moved it an hour.
    const purged = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL timezone = 'America/New_York'`;
      return purgeExpiredAccessRecords(now, tx);
    });
    expect(purged).toBe(1);
    expect((await records()).map((row) => row.ip)).toEqual([
      "203.0.113.21",
      "203.0.113.22",
    ]);
  });

  test("the planner schedules the purge once per UTC day", async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
    registerAppJobs();
    await runPlanner({ now: new Date("2026-11-17T08:00:00Z") });
    await runPlanner({ now: new Date("2026-11-17T20:00:00Z") });
    await runPlanner({ now: new Date("2026-11-18T01:00:00Z") });
    const planned = await prisma.job.findMany({
      where: { kind: ACCESS_RECORDS_PURGE_KIND },
      select: { dedupeKey: true },
      orderBy: { id: "asc" },
    });
    expect(planned.map((job) => job.dedupeKey)).toEqual([
      "purge:2026-11-17",
      "purge:2026-11-18",
    ]);
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });

  test("a record outlives its account: the table has no foreign key", async () => {
    const constraints = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_constraint WHERE conrelid = 'access_records'::regclass AND contype = 'f'`;
    expect(constraints[0]?.n).toBe(0n);
  });

  test("the export script answers by person and period, with the agents when asked", async () => {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const agent = await prisma.user.findFirstOrThrow({
      where: { ownerId: ana.id },
    });
    await prisma.$executeRaw`INSERT INTO access_records (user_id, principal, ip, port, channel, occurred_at) VALUES
      (${ana.id}, 'HUMAN', '203.0.113.30', 51000, 'web', '2026-05-01T10:00:00Z'),
      (${ana.id}, 'HUMAN', '203.0.113.31', NULL, 'web', '2026-06-01T10:00:00Z'),
      (${agent.id}, 'AGENT', '203.0.113.32', NULL, 'mcp', '2026-05-02T10:00:00Z'),
      (424242, 'HUMAN', '203.0.113.33', NULL, 'web', '2026-05-03T10:00:00Z')`;
    const run = async (...args: string[]) => {
      const child = Bun.spawn(
        ["bun", "scripts/export-access-records.ts", ...args],
        {
          env: {
            ...process.env,
            DATABASE_URL: process.env.MIGRATION_DATABASE_URL,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, code };
    };
    const may = ["--from", "2026-05-01", "--to", "2026-05-31"];
    const alone = await run(
      "--user",
      "ana@example.com",
      ...may,
      "--format",
      "json",
    );
    expect(alone.code).toBe(0);
    expect(
      JSON.parse(alone.stdout).map((row: { ip: string }) => row.ip),
    ).toEqual(["203.0.113.30"]);
    const withAgents = await run(
      "--user",
      ana.id.toString(),
      ...may,
      "--with-agents",
    );
    expect(withAgents.code).toBe(0);
    expect(withAgents.stdout.trim().split("\n")).toEqual([
      "user_id,principal,org_id,ip,port,channel,occurred_at",
      `${ana.id},HUMAN,,203.0.113.30,51000,web,2026-05-01T10:00:00.000Z`,
      `${agent.id},AGENT,,203.0.113.32,,mcp,2026-05-02T10:00:00.000Z`,
    ]);
    // NOTE: a deleted account is found by its id alone.
    const gone = await run("--user", "424242", ...may);
    expect(gone.stdout).toContain("424242,HUMAN,,203.0.113.33");
    const unknown = await run("--user", "nobody@example.com", ...may);
    expect(unknown.code).toBe(1);
  });
});
