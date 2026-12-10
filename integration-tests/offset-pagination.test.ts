import { afterEach, beforeEach, expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import { normalize } from "@/../scripts/lib/openapi-normalize";
import {
  AdminOrganizationsPageSchema,
  AdminUsersPageSchema,
} from "@/api/features/admin/admin.schemas";
import { OversightPageSchema } from "@/api/features/core/principals/principals.schemas";
import { listClients } from "@/api/features/mcp/mcp.service";
import {
  McpClientsPageSchema,
  McpTokensPageSchema,
} from "@/api/features/mcp/mcp-admin.schemas";
import appPrisma from "@/api/lib/prisma";
import systemPrisma from "@/api/lib/system-prisma";
import { countTransactions } from "@/tests/utils/count-transactions";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { dropOtherOrganizations } from "./helpers/organizations";
import {
  api,
  createHuman,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#957 (docs/pagination.md). The tables paged by number, walked page by page over
// thousands of rows. Untouched, every row is seen exactly once and no page repeats a row of its own,
// which a sort without the id as tiebreak fails (ten rows share each millisecond here). Touched between
// two pages, the documented offset behaviour and nothing worse: a row created above the position
// shifts the later pages down by one, so the last row of a page is seen again at the top of the next
// and none is lost, and a row deleted above shifts them up by one, so one row is skipped.

type Page = { ids: string[]; total: number; page: number; totalPages: number };

async function readPage(
  path: string,
  headers: Record<string, string>,
  key: string,
): Promise<Page> {
  const body = await okJson<Record<string, unknown>>(
    await api(path, { headers }),
  );
  return {
    ids: (body[key] as Array<{ id: string }>).map((row) => row.id),
    total: body.total as number,
    page: body.page as number,
    totalPages: body.totalPages as number,
  };
}

async function walk(
  path: (page: number) => string,
  headers: Record<string, string>,
  key: string,
): Promise<{ ids: string[]; pages: number }> {
  const ids: string[] = [];
  let page = 1;
  let totalPages = 1;
  do {
    const read = await readPage(path(page), headers, key);
    // NOTE: never a row twice inside one page.
    expect(new Set(read.ids).size).toBe(read.ids.length);
    ids.push(...read.ids);
    totalPages = read.totalPages;
    page++;
  } while (page <= totalPages);
  return { ids, pages: totalPages };
}

function expectExactlyOnce(seen: string[], expected: Set<string>) {
  expect(seen.length).toBe(new Set(seen).size);
  const missing = [...expected].filter((id) => !seen.includes(id));
  const extra = seen.filter((id) => !expected.has(id));
  expect({ missing, extra }).toEqual({ missing: [], extra: [] });
}

async function operatorHeaders() {
  const operator = await createHuman({
    email: "op@example.com",
    handle: "op",
    role: "ADMIN",
  });
  return {
    operator,
    headers: withCookie(
      await sessionCookieFor({ ...operator, googleId: null }),
    ),
  };
}

describeIntegration("tables paged by number", () => {
  beforeEach(dropOtherOrganizations);
  afterEach(dropOtherOrganizations);

  test("10 000 organizations walked 100 a page are each seen once, and a write between two pages shifts by one row, as documented", async () => {
    // NOTE: ten organizations in each millisecond, so most pages end inside a run of equal
    // timestamps and only the id orders them.
    await prisma.$executeRaw`
      INSERT INTO "organizations" ("slug", "name", "created_at")
      SELECT 'carga-' || g, 'Carga ' || g,
        TIMESTAMPTZ '2026-01-01T00:00:00Z' + (g / 10) * INTERVAL '1 millisecond'
      FROM generate_series(1, 10000) AS g`;
    const { headers } = await operatorHeaders();
    const before = await prisma.organization.findMany({
      where: { deletedAt: null },
      select: { id: true },
    });
    const expected = new Set(before.map((row) => row.id.toString()));
    expect(expected.size).toBeGreaterThan(10000);
    const path = (page: number) =>
      `/api/admin/organizations?pageSize=100&page=${page}`;
    const walked = await walk(path, headers, "organizations");
    expect(walked.pages).toBe(Math.ceil(expected.size / 100));
    expectExactlyOnce(walked.ids, expected);

    // NOTE: a row created above the position: the next page starts with the last row of this one,
    // and the row after it is not lost.
    const third = await readPage(path(3), headers, "organizations");
    const fourthBefore = await readPage(path(4), headers, "organizations");
    await prisma.$executeRaw`
      INSERT INTO "organizations" ("slug", "name") VALUES ('nova-acima', 'Nova')`;
    const fourthAfter = await readPage(path(4), headers, "organizations");
    expect(fourthAfter.ids[0]).toBe(third.ids.at(-1) as string);
    expect(fourthAfter.ids.slice(1)).toEqual(fourthBefore.ids.slice(0, -1));
    expect(new Set(fourthAfter.ids).size).toBe(100);

    // NOTE: a row deleted above the position: the next page starts one row later, so the row that
    // was first on it is the one skipped.
    const fifthBefore = await readPage(path(5), headers, "organizations");
    await prisma.organization.delete({
      where: { id: BigInt(third.ids[0] as string) },
    });
    const fifthAfter = await readPage(path(5), headers, "organizations");
    expect(fifthAfter.ids.slice(0, -1)).toEqual(fifthBefore.ids.slice(1));
  }, 120_000);

  test("a page past the end answers the last page, an empty search page 1 with the total, and a page size past the ceiling a 422 that names it", async () => {
    await prisma.$executeRaw`
      INSERT INTO "organizations" ("slug", "name")
      SELECT 'poucas-' || g, 'Poucas ' || g FROM generate_series(1, 45) AS g`;
    const { headers } = await operatorHeaders();
    const past = await okJson<{
      organizations: unknown[];
      total: number;
      page: number;
      pageSize: number;
      totalPages: number;
    }>(
      await api("/api/admin/organizations?search=poucas&page=999&pageSize=20", {
        headers,
      }),
    );
    expect(past).toMatchObject({
      total: 45,
      page: 3,
      pageSize: 20,
      totalPages: 3,
    });
    expect(past.organizations).toHaveLength(5);
    // NOTE: fazer-ai/projects#997. The answer is what the published 200 says it is.
    expect(
      Value.Errors(AdminOrganizationsPageSchema, past).First(),
    ).toBeUndefined();
    const none = await okJson<Record<string, unknown>>(
      await api("/api/admin/organizations?search=nenhuma&page=4", {
        headers,
      }),
    );
    expect(none).toMatchObject({
      organizations: [],
      total: 0,
      page: 1,
      totalPages: 0,
    });
    for (const route of [
      "/api/admin/organizations",
      "/api/admin/users",
      "/api/admin/deletions",
      "/api/v1/exports",
    ]) {
      const refused = await api(`${route}?pageSize=101`, { headers });
      expect(refused.status).toBe(422);
      const body = (await refused.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ code: "page_size_too_large", max: 100 });
      expect(String(body.error)).toContain("100");
      expect((await api(`${route}?pageSize=100`, { headers })).status).toBe(
        200,
      );
    }
  });

  test("500 exports of one organization walked 30 a page are each seen once, and expired=false leaves the expired out", async () => {
    const { operator, headers } = await operatorHeaders();
    const now = Date.now();
    await prisma.export.createMany({
      data: Array.from({ length: 500 }, (_, i) => ({
        orgId: 1n,
        scope: "organization" as const,
        requestedById: operator.id,
        status: i % 5 === 0 ? ("EXPIRED" as const) : ("FAILED" as const),
        error: "build_failed",
        // NOTE: five exports in each millisecond.
        createdAt: new Date(now - 3_600_000 + Math.floor(i / 5)),
      })),
    });
    const all = await prisma.export.findMany({
      select: { id: true, status: true },
    });
    const everything = await walk(
      (page) => `/api/v1/exports?scope=organization&pageSize=30&page=${page}`,
      headers,
      "data",
    );
    expect(everything.pages).toBe(17);
    expectExactlyOnce(
      everything.ids,
      new Set(all.map((row) => row.id.toString())),
    );
    const unexpired = await walk(
      (page) =>
        `/api/v1/exports?scope=organization&expired=false&pageSize=30&page=${page}`,
      headers,
      "data",
    );
    expectExactlyOnce(
      unexpired.ids,
      new Set(
        all
          .filter((row) => row.status !== "EXPIRED")
          .map((row) => row.id.toString()),
      ),
    );
    expect(unexpired.ids).toHaveLength(400);
  }, 60_000);

  // NOTE: Codex r3 on #971. A member asking for the organization's scope, which only the admin view
  // reads, gets no row at all, never every export of the organization.
  test("a scope the caller may not read lists nothing", async () => {
    const { operator } = await operatorHeaders();
    const member = await createHuman({
      email: "membro@example.com",
      handle: "membro",
    });
    await prisma.export.createMany({
      data: Array.from({ length: 3 }, () => ({
        orgId: 1n,
        scope: "organization" as const,
        requestedById: operator.id,
        status: "FAILED" as const,
        error: "build_failed",
      })),
    });
    const headers = withCookie(
      await sessionCookieFor({ ...member, googleId: null }),
    );
    const page = await okJson<Record<string, unknown>>(
      await api("/api/v1/exports?scope=organization&page=2", { headers }),
    );
    expect(page).toMatchObject({ data: [], total: 0, page: 1, totalPages: 0 });
  });

  test("the admin users list walked 7 a page sees each person once", async () => {
    const { headers } = await operatorHeaders();
    for (let i = 0; i < 40; i++)
      await createHuman({ email: `p${i}@example.com`, handle: `p${i}` });
    const humans = await prisma.user.findMany({
      where: { kind: "HUMAN" },
      select: { id: true },
    });
    const walked = await walk(
      (page) => `/api/admin/users?pageSize=7&page=${page}`,
      headers,
      "users",
    );
    expectExactlyOnce(
      walked.ids,
      new Set(humans.map((row) => row.id.toString())),
    );
    // NOTE: fazer-ai/projects#997. The answer is what the published 200 says it is.
    const first = await okJson<unknown>(
      await api("/api/admin/users?pageSize=7", { headers }),
    );
    expect(Value.Errors(AdminUsersPageSchema, first).First()).toBeUndefined();
  }, 60_000);

  // NOTE: fazer-ai/projects#997. `mcp_oauth_clients` has no `org_id` and the app role reads it: a page
  // of clients takes no connection from the system client's pool (BYPASSRLS), which token resolution
  // and the jobs need, and is still read in one snapshot.
  test("the MCP clients are read through the app client, in one Repeatable Read snapshot with the read budgets", async () => {
    // NOTE: the fixture first, before any hook is installed, so a failing fixture leaves nothing
    // patched (Codex r12 on #1001).
    const clientId = "cliente-997-snapshot";
    await prisma.mcpOAuthClient.deleteMany({ where: { clientId } });
    await prisma.mcpOAuthClient.create({
      data: {
        clientId,
        name: "Snapshot",
        redirectUris: ["http://localhost/callback"],
      },
    });
    const app = countTransactions(appPrisma as never);
    const system = countTransactions(systemPrisma as never);
    // NOTE: the options the page's transaction was opened with, and the role and isolation the
    // database reports from inside it.
    const target = appPrisma as unknown as {
      $transaction: (...args: unknown[]) => Promise<unknown>;
    };
    const counted = target.$transaction;
    const options: unknown[] = [];
    target.$transaction = (...args: unknown[]) => {
      options.push(args[1]);
      const fn = args[0] as (tx: unknown) => Promise<unknown>;
      return counted.call(
        appPrisma,
        async (tx: unknown) => {
          const [inside] = await (
            tx as {
              $queryRaw: (
                q: TemplateStringsArray,
              ) => Promise<Array<{ role: string; isolation: string }>>;
            }
          )
            .$queryRaw`SELECT current_user AS role, current_setting('transaction_isolation') AS isolation`;
          seen.push(inside as { role: string; isolation: string });
          // NOTE: the count and the rows both read through this transaction's delegate (Codex r11 on
          // #1001), so they come from the one snapshot.
          const delegate = (tx as Record<string, Record<string, unknown>>)
            .mcpOAuthClient as Record<string, (...a: unknown[]) => unknown>;
          const observed = new Proxy(tx as object, {
            get(base, property, receiver) {
              if (property !== "mcpOAuthClient")
                return Reflect.get(base, property, receiver);
              return new Proxy(delegate, {
                get(inner, method, innerReceiver) {
                  const value = Reflect.get(inner, method, innerReceiver);
                  if (typeof value !== "function") return value;
                  return (...callArgs: unknown[]) => {
                    reads.push(String(method));
                    return value.apply(inner, callArgs);
                  };
                },
              });
            },
          });
          return fn(observed);
        },
        args[1],
      );
    };
    const seen: Array<{ role: string; isolation: string }> = [];
    const reads: string[] = [];
    try {
      const page = await listClients({ pageSize: 5 });
      expect(page.items.length).toBeGreaterThan(0);
      expect(reads).toEqual(["count", "findMany"]);
      expect(page.pageSize).toBe(5);
      expect({ app: app.total(), system: system.total() }).toEqual({
        app: 1,
        system: 0,
      });
      expect(options).toEqual([
        { isolationLevel: "RepeatableRead", maxWait: 10_000, timeout: 30_000 },
      ]);
      expect(seen).toEqual([
        { role: "projects_test_app", isolation: "repeatable read" },
      ]);
    } finally {
      target.$transaction = counted;
      app.restore();
      system.restore();
      await prisma.mcpOAuthClient.deleteMany({ where: { clientId } });
    }
  });

  // NOTE: fazer-ai/projects#997. A client registered between the count and the rows of a page: the
  // page and its total are both the snapshot's, so the newest-first page neither shows the client its
  // total did not count nor drops the last row it did, and the next read sees it.
  test("an MCP client registered between the count and the rows is in neither, and in the next page read", async () => {
    const prefix = "cliente-997-concorrente";
    const cleanUp = () =>
      prisma.mcpOAuthClient.deleteMany({
        where: { clientId: { startsWith: prefix } },
      });
    await cleanUp();
    // NOTE: the clients go in every case, a failing read included: the reset between tests leaves
    // `mcp_oauth_clients` alone (Codex r15 on #1001).
    try {
      for (let i = 0; i < 6; i++)
        await prisma.mcpOAuthClient.create({
          data: {
            clientId: `${prefix}-${i}`,
            name: `Antes ${i}`,
            redirectUris: ["http://localhost/callback"],
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
          },
        });
      const lateId = `${prefix}-tarde`;
      const before = await prisma.mcpOAuthClient.findMany({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 5,
        select: { clientId: true },
      });
      const totalBefore = await prisma.mcpOAuthClient.count();
      const target = appPrisma as unknown as {
        $transaction: (...args: unknown[]) => Promise<unknown>;
      };
      const original = target.$transaction;
      let inserted = false;
      // NOTE: the insert runs on the test's own connection, committed, once the page's count returned
      // and before its rows are read.
      target.$transaction = (...args: unknown[]) => {
        const fn = args[0] as (tx: unknown) => Promise<unknown>;
        return original.call(
          appPrisma,
          async (tx: unknown) => {
            const delegate = (tx as Record<string, Record<string, unknown>>)
              .mcpOAuthClient as Record<string, (...a: unknown[]) => unknown>;
            const observed = new Proxy(tx as object, {
              get(base, property, receiver) {
                if (property !== "mcpOAuthClient")
                  return Reflect.get(base, property, receiver);
                return new Proxy(delegate, {
                  get(inner, method, innerReceiver) {
                    const value = Reflect.get(inner, method, innerReceiver);
                    if (method !== "count" || typeof value !== "function")
                      return value;
                    return async (...callArgs: unknown[]) => {
                      const counted = await value.apply(inner, callArgs);
                      await prisma.mcpOAuthClient.create({
                        data: {
                          clientId: lateId,
                          name: "Tarde",
                          redirectUris: ["http://localhost/callback"],
                          createdAt: new Date(Date.now() + 60_000),
                        },
                      });
                      inserted = true;
                      return counted;
                    };
                  },
                });
              },
            });
            return fn(observed);
          },
          args[1],
        );
      };
      try {
        const page = await listClients({ pageSize: 5 });
        expect(inserted).toBe(true);
        expect(page.total).toBe(totalBefore);
        expect(page.items.map((item) => item.clientId)).toEqual(
          before.map((row) => row.clientId),
        );
      } finally {
        target.$transaction = original;
      }
      const next = await listClients({ pageSize: 5 });
      expect(next.total).toBe(totalBefore + 1);
      expect(next.items[0]?.clientId).toBe(lateId);
    } finally {
      await cleanUp();
    }
  });

  // NOTE: fazer-ai/projects#985. The Admin's agents and keys came whole from the server. Now an agent is
  // a row with every one of its keys, walked by page, and the organization's live admin keys are
  // counted on every page, not on the page's agents.
  test("the agents and keys walked 7 a page see each agent once, with all of its keys, and the live admin keys of the whole organization", async () => {
    const { operator, headers } = await operatorHeaders();
    const owners = [];
    for (let i = 0; i < 20; i++)
      owners.push(
        await createHuman({ email: `a${i}@example.com`, handle: `a${i}` }),
      );
    const agents = await prisma.user.findMany({
      where: { kind: "AGENT", ownerId: { in: owners.map((o) => o.id) } },
      select: { id: true },
    });
    const operatorAgent = await prisma.user.findFirstOrThrow({
      where: { ownerId: operator.id, isDefaultAgent: true },
      select: { id: true },
    });
    const day = 24 * 3600_000;
    const key = (userId: bigint, n: number, extra: object = {}) =>
      prisma.apiKey.create({
        data: {
          orgId: 1n,
          userId,
          name: `k${n}`,
          tokenHash: `hash-985-${n}`,
          prefix: `fzp_${n}`,
          scopes: ["read"],
          ...extra,
        },
      });
    // NOTE: three keys on the last agent of the list, so its row carries all three on whatever page it
    // lands; live admin keys spread over the list, and an expired and a revoked one that do not count.
    const last = agents.at(-1)?.id as bigint;
    await key(last, 1);
    await key(last, 2, { revokedAt: new Date() });
    const firstAdminExpiry = new Date(Date.now() + day);
    await key(last, 3, {
      scopes: ["read", "admin"],
      expiresAt: new Date(firstAdminExpiry.getTime() + 60_000),
    });
    await key(agents[0]?.id as bigint, 4, {
      scopes: ["admin"],
      expiresAt: firstAdminExpiry,
    });
    await key(agents[1]?.id as bigint, 5, {
      scopes: ["admin"],
      expiresAt: new Date(Date.now() - day),
    });
    await key(agents[2]?.id as bigint, 6, {
      scopes: ["admin"],
      expiresAt: new Date(Date.now() + day),
      revokedAt: new Date(),
    });
    const expected = new Set(
      [...agents, operatorAgent].map((row) => row.id.toString()),
    );
    const seen: string[] = [];
    let page = 1;
    let totalPages = 1;
    do {
      const body = await okJson<{
        data: Array<{ id: string; apiKeys: Array<{ name: string }> }>;
        total: number;
        page: number;
        pageSize: number;
        totalPages: number;
        liveAdminKeys: number;
        nextAdminExpiry: string | null;
      }>(
        await api(`/api/v1/admin/agents?pageSize=7&page=${page}`, { headers }),
      );
      // NOTE: the answer is what the published 200 says it is (Codex verifier on #996).
      expect(Value.Errors(OversightPageSchema, body).First()).toBeUndefined();
      // NOTE: the earliest expiry among the live admin keys, whatever page holds the key.
      expect(body.nextAdminExpiry).toBe(firstAdminExpiry.toISOString());
      expect(body.page).toBe(page);
      expect(body.pageSize).toBe(7);
      expect(body.total).toBe(expected.size);
      expect(body.liveAdminKeys).toBe(2);
      expect(new Set(body.data.map((row) => row.id)).size).toBe(
        body.data.length,
      );
      const lastRow = body.data.find((row) => row.id === last.toString());
      if (lastRow)
        expect(lastRow.apiKeys.map((k) => k.name)).toEqual(["k1", "k2", "k3"]);
      seen.push(...body.data.map((row) => row.id));
      totalPages = body.totalPages;
      page++;
    } while (page <= totalPages);
    expect(totalPages).toBe(Math.ceil(expected.size / 7));
    expectExactlyOnce(seen, expected);

    // NOTE: with no page asked for, the ceiling: every one of these, as the route answered before it
    // paged; past the ceiling the 422 that names it, and past the end the last page.
    const whole = await okJson<{ data: unknown[]; pageSize: number }>(
      await api("/api/v1/admin/agents", { headers }),
    );
    expect(whole.pageSize).toBe(100);
    expect(whole.data.length).toBe(expected.size);
    const tooLarge = await api("/api/v1/admin/agents?pageSize=101", {
      headers,
    });
    expect(tooLarge.status).toBe(422);
    expect(await tooLarge.json()).toMatchObject({ max: 100 });
    const past = await okJson<{ page: number; data: unknown[] }>(
      await api("/api/v1/admin/agents?pageSize=7&page=99", { headers }),
    );
    expect(past.page).toBe(totalPages);
    expect(past.data.length).toBeGreaterThan(0);
  }, 60_000);

  // NOTE: fazer-ai/projects#985. The Admin's MCP clients came whole, and the live tokens every one up to
  // 500 with no word of the cut. Both page now, by the same contract, and the tokens narrow to the
  // clients of a page (Codex verifier on #996).
  test("the MCP clients walked 4 a page see each client once", async () => {
    const { headers } = await operatorHeaders();
    const clientIds = Array.from({ length: 10 }, (_, i) => `cliente-985-${i}`);
    // NOTE: the reset of the suite does not reach the clients: a run cut short leaves these behind.
    await prisma.mcpOAuthClient.deleteMany({
      where: { clientId: { in: clientIds } },
    });
    for (let i = 0; i < 10; i++) {
      await prisma.mcpOAuthClient.create({
        data: {
          clientId: `cliente-985-${i}`,
          name: `Cliente ${i}`,
          redirectUris: ["http://localhost/callback"],
        },
      });
    }
    try {
      const seen: string[] = [];
      let page = 1;
      let totalPages = 1;
      do {
        const body = await okJson<Record<string, unknown>>(
          await api(`/api/mcp/admin/clients?pageSize=4&page=${page}`, {
            headers,
          }),
        );
        // NOTE: the answer is what the published 200 says it is.
        expect(
          Value.Errors(McpClientsPageSchema, body).First(),
        ).toBeUndefined();
        const clients = body.clients as Array<{ clientId: string }>;
        seen.push(...clients.map((client) => client.clientId));
        totalPages = body.totalPages as number;
        page++;
      } while (page <= totalPages);
      expect(totalPages).toBeGreaterThanOrEqual(3);
      for (const clientId of clientIds)
        expect(seen.filter((id) => id === clientId).length).toBe(1);
      expect(new Set(seen).size).toBe(seen.length);
      const tooLarge = await api("/api/mcp/admin/clients?pageSize=101", {
        headers,
      });
      expect(tooLarge.status).toBe(422);
      expect(await tooLarge.json()).toMatchObject({ max: 100 });
      const past = await okJson<{ page: number; totalPages: number }>(
        await api("/api/mcp/admin/clients?pageSize=4&page=99", { headers }),
      );
      expect(past.page).toBe(past.totalPages);
    } finally {
      await prisma.mcpOAuthClient.deleteMany({
        where: { clientId: { in: clientIds } },
      });
    }
  }, 60_000);

  test("the live MCP tokens page past 500 with nothing cut, and narrow to the clients asked", async () => {
    const { headers } = await operatorHeaders();
    const owner = await createHuman({
      email: "mcp@example.com",
      handle: "mcp-dono",
    });
    const agent = await prisma.user.findFirstOrThrow({
      where: { ownerId: owner.id, isDefaultAgent: true },
    });
    const clientIds = ["tokens-985-a", "tokens-985-b", "tokens-985-c"];
    await prisma.mcpOAuthClient.deleteMany({
      where: { clientId: { in: clientIds } },
    });
    for (const clientId of clientIds)
      await prisma.mcpOAuthClient.create({
        data: { clientId, name: clientId, redirectUris: ["http://x/cb"] },
      });
    try {
      const later = new Date(Date.now() + 3600_000);
      // NOTE: 503 live tokens on a, 4 on b, 2 on c, and on c a revoked and an expired one that are no
      // live token.
      const rows = [
        ...Array.from({ length: 503 }, () => "tokens-985-a"),
        ...Array.from({ length: 4 }, () => "tokens-985-b"),
        ...Array.from({ length: 2 }, () => "tokens-985-c"),
      ].map((clientId, i) => ({
        orgId: 1n,
        tokenHash: `hash-tokens-985-${i}`,
        clientId,
        agentId: agent.id,
        scopes: ["read" as const],
        expiresAt: later,
      }));
      await prisma.mcpOAuthAccessToken.createMany({ data: rows });
      await prisma.mcpOAuthAccessToken.createMany({
        data: [
          {
            orgId: 1n,
            tokenHash: "hash-tokens-985-revoked",
            clientId: "tokens-985-c",
            agentId: agent.id,
            scopes: ["read"],
            expiresAt: later,
            revokedAt: new Date(),
          },
          {
            orgId: 1n,
            tokenHash: "hash-tokens-985-expired",
            clientId: "tokens-985-c",
            agentId: agent.id,
            scopes: ["read"],
            expiresAt: new Date(Date.now() - 1000),
          },
        ],
      });
      const live = await prisma.mcpOAuthAccessToken.findMany({
        where: {
          clientId: { in: clientIds },
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { id: true },
      });
      expect(live.length).toBe(509);

      // NOTE: with no page asked for, the ceiling, and past it every page: 509 tokens, none cut.
      const first = await okJson<Record<string, unknown>>(
        await api("/api/mcp/admin/tokens", { headers }),
      );
      expect(Value.Errors(McpTokensPageSchema, first).First()).toBeUndefined();
      expect(first.pageSize).toBe(100);
      expect(first.total).toBe(509);
      const walked = await walk(
        (page) => `/api/mcp/admin/tokens?pageSize=100&page=${page}`,
        headers,
        "tokens",
      );
      expect(walked.pages).toBe(6);
      expectExactlyOnce(
        walked.ids,
        new Set(live.map((row) => row.id.toString())),
      );

      // NOTE: narrowed to b and c, the 6 live tokens of those two, walked 4 a page.
      const narrowed = await walk(
        (page) =>
          `/api/mcp/admin/tokens?clientId=tokens-985-b&clientId=tokens-985-c&pageSize=4&page=${page}`,
        headers,
        "tokens",
      );
      expect(narrowed.pages).toBe(2);
      const ofBC = await prisma.mcpOAuthAccessToken.findMany({
        where: {
          clientId: { in: ["tokens-985-b", "tokens-985-c"] },
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { id: true },
      });
      expectExactlyOnce(
        narrowed.ids,
        new Set(ofBC.map((row) => row.id.toString())),
      );
      const one = await okJson<{
        tokens: Array<{ clientId: string }>;
        total: number;
      }>(await api("/api/mcp/admin/tokens?clientId=tokens-985-c", { headers }));
      expect(one.total).toBe(2);
      expect(one.tokens.every((t) => t.clientId === "tokens-985-c")).toBe(true);

      // NOTE: Codex r34 and r35 on #996. 101 clients however they are written, each repeated, or in
      // three values with commas (40, 40 and 21), which `ArrayQuery` decodes past the ceiling: the same
      // 422 that names it.
      const ids = Array.from({ length: 101 }, (_, i) => `c${i}`);
      const groups = [ids.slice(0, 40), ids.slice(40, 80), ids.slice(80)];
      for (const query of [
        ids.map((id) => `clientId=${id}`).join("&"),
        groups.map((group) => `clientId=${group.join(",")}`).join("&"),
        // NOTE: Codex r36. Groups of 50 and 51, the second past 200 characters as one value.
        `clientId=${ids.slice(0, 50).join(",")}&clientId=${ids.slice(50).join(",")}`,
      ]) {
        const tooMany = await api(`/api/mcp/admin/tokens?${query}`, {
          headers,
        });
        expect(tooMany.status).toBe(422);
        expect(await tooMany.json()).toMatchObject({
          code: "too_many_client_ids",
          max: 100,
        });
      }
      const longId = await api(
        `/api/mcp/admin/tokens?clientId=${"x".repeat(201)}`,
        { headers },
      );
      expect(longId.status).toBe(422);
      expect(await longId.json()).toMatchObject({
        code: "invalid_client_id",
        max: 200,
      });
      const nul = await api("/api/mcp/admin/tokens?clientId=a%00b", {
        headers,
      });
      expect(nul.status).toBe(422);
      expect(await nul.json()).toMatchObject({ code: "invalid_client_id" });
      const tooLarge = await api("/api/mcp/admin/tokens?pageSize=101", {
        headers,
      });
      expect(tooLarge.status).toBe(422);
      expect(await tooLarge.json()).toMatchObject({ max: 100 });
      const past = await okJson<{ page: number; tokens: unknown[] }>(
        await api("/api/mcp/admin/tokens?pageSize=100&page=99", { headers }),
      );
      expect(past.page).toBe(6);
      expect(past.tokens.length).toBe(9);
    } finally {
      await prisma.mcpOAuthClient.deleteMany({
        where: { clientId: { in: clientIds } },
      });
    }
  }, 60_000);

  // NOTE: fazer-ai/projects#985 (Codex verifier on #996) and #997. The published document says how the
  // five lists of the Admin page: `page` and `pageSize` in the query (and `clientId` on the tokens,
  // `search` on the people and organizations), and a 200 with the rows and `total`, `page`, `pageSize`
  // and `totalPages`, next to the errors the route declares in `response` (which is what types them in
  // the Eden treaty, and which once replaced the 200 wholesale). The document is normalized as
  // `bun openapi:generate` does, since that is what is published.
  test("the published document gives the five Admin lists their page parameters, their 200 and their errors", async () => {
    type Schema = {
      required?: string[];
      properties?: Record<
        string,
        { type?: string; enum?: string[]; const?: string }
      >;
      anyOf?: Schema[];
      additionalProperties?: boolean;
    };
    type Document = {
      paths: Record<
        string,
        Record<
          string,
          {
            parameters?: Array<{ name: string; in: string }>;
            responses?: Record<
              string,
              { content?: Record<string, { schema?: Schema }> }
            >;
          }
        >
      >;
    };
    // NOTE: the document Scalar reads (`/api/docs/json`) carries the 200 itself, and the committed one is
    // that document normalized.
    // NOTE: the spelling with a trailing slash is served too, and carries the same 200 (Codex r2 on #1001).
    const slashed = await okJson<Document>(await api("/api/docs/json/"));
    expect(
      slashed.paths["/admin/users"]?.get?.responses?.["200"],
    ).toBeDefined();
    const served = await okJson<Document>(await api("/api/docs/json"));
    const document = normalize(structuredClone(served)) as Document;
    for (const [path, key, extra, more] of [
      [
        "/v1/admin/agents",
        "data",
        [],
        ["liveAdminKeys", "liveAt", "nextAdminExpiry"],
      ],
      ["/mcp/admin/clients", "clients", [], []],
      ["/mcp/admin/tokens", "tokens", ["clientId"], []],
      ["/admin/users", "users", ["pending", "search"], []],
      ["/admin/organizations", "organizations", ["search"], []],
    ] as const) {
      const operation = document.paths[path]?.get;
      const query = (operation?.parameters ?? [])
        .filter((parameter) => parameter.in === "query")
        .map((parameter) => parameter.name)
        .sort();
      expect({ path, query }).toEqual({
        path,
        query: ["page", "pageSize", ...extra].sort(),
      });
      const responses = operation?.responses ?? {};
      expect({ path, statuses: Object.keys(responses).sort() }).toEqual({
        path,
        statuses: ["200", "401", "403", "422", "429", "503"],
      });
      // NOTE: the page's schema in the served document and in the published one, the normalizer's
      // output (Codex r20 on #1001).
      for (const [source, read] of [
        ["served", served],
        ["published", document],
      ] as const) {
        const schema =
          read.paths[path]?.get?.responses?.["200"]?.content?.[
            "application/json"
          ]?.schema;
        const fields = [
          key,
          "total",
          "page",
          "pageSize",
          "totalPages",
          ...more,
        ];
        expect({
          path,
          source,
          required: [...(schema?.required ?? [])].sort(),
        }).toEqual({
          path,
          source,
          required: [...fields].sort(),
        });
        expect({ path, source, type: schema?.properties?.[key]?.type }).toEqual(
          { path, source, type: "array" },
        );
        for (const field of ["total", "page", "pageSize", "totalPages"])
          expect({
            path,
            source,
            field,
            type: schema?.properties?.[field]?.type,
          }).toEqual({
            path,
            source,
            field,
            type: "integer",
          });
      }
    }
    // NOTE: fazer-ai/projects#997. Every list paged by number publishes the 422 it answers to a page
    // size past the ceiling: `code` naming it and the ceiling in `max`, not the generic `{ error }`.
    // NOTE: fazer-ai/projects#1002. As two shapes: the refused one, which requires `code` and `max`
    // together, and the generic one, `error` alone (or, on the deletions, their refusal body).
    const refusalOf = (path: string) => {
      const shapes =
        document.paths[path]?.get?.responses?.["422"]?.content?.[
          "application/json"
        ]?.schema?.anyOf ?? [];
      const refused = shapes.find((shape) => shape.properties?.max);
      const generic = shapes.find((shape) => !shape.properties?.max);
      // NOTE: one code is published as `const`, several as `enum`.
      const code = refused?.properties?.code;
      return {
        path,
        shapes: shapes.length,
        codes: code?.enum ?? (code?.const ? [code.const] : []),
        max: refused?.properties?.max?.type,
        required: [...(refused?.required ?? [])].sort(),
        generic: generic?.required,
        genericClosed: generic?.additionalProperties === false,
      };
    };
    for (const path of [
      "/v1/admin/agents",
      "/mcp/admin/clients",
      "/admin/users",
      "/admin/organizations",
      "/admin/deletions",
      "/v1/exports",
    ]) {
      expect(refusalOf(path)).toEqual({
        path,
        shapes: 2,
        codes: ["page_size_too_large"],
        max: "integer",
        required: ["code", "error", "max"],
        generic: ["error"],
        genericClosed: true,
      });
    }
    expect(refusalOf("/mcp/admin/tokens")).toEqual({
      path: "/mcp/admin/tokens",
      shapes: 2,
      codes: [
        "page_size_too_large",
        "too_many_client_ids",
        "invalid_client_id",
      ],
      max: "integer",
      required: ["code", "error", "max"],
      generic: ["error"],
      genericClosed: true,
    });
  });

  test("the deletions list pages the open requests first and the settled ones after, each once", async () => {
    const { headers } = await operatorHeaders();
    const now = Date.now();
    await prisma.deletionRequest.createMany({
      data: [
        ...Array.from({ length: 7 }, (_, i) => ({
          subject: "organization" as const,
          // NOTE: one open request per organization; the record has no foreign key on purpose.
          orgId: 5000n + BigInt(i),
          subjectName: `Aberta ${i}`,
          requestedVia: "web" as const,
          dueAt: new Date(now + (i + 1) * 86_400_000),
        })),
        ...Array.from({ length: 9 }, (_, i) => ({
          subject: "organization" as const,
          orgId: 6000n + BigInt(i),
          subjectName: `Fechada ${i}`,
          requestedVia: "web" as const,
          dueAt: new Date(now - 86_400_000),
          canceledAt: new Date(now - (i + 1) * 3_600_000),
          canceledVia: "web" as const,
          settledAt: new Date(now - (i + 1) * 3_600_000),
        })),
      ],
    });
    const rows = await prisma.deletionRequest.findMany({
      select: { id: true },
    });
    const walked = await walk(
      (page) => `/api/admin/deletions?pageSize=5&page=${page}`,
      headers,
      "data",
    );
    expect(walked.pages).toBe(4);
    expectExactlyOnce(
      walked.ids,
      new Set(rows.map((row) => row.id.toString())),
    );
    const names = await prisma.deletionRequest.findMany({
      where: { id: { in: walked.ids.map(BigInt) } },
      select: { id: true, subjectName: true },
    });
    const nameOf = new Map(
      names.map((row) => [row.id.toString(), row.subjectName]),
    );
    expect(walked.ids.map((id) => nameOf.get(id))).toEqual([
      ...Array.from({ length: 7 }, (_, i) => `Aberta ${i}`),
      ...Array.from({ length: 9 }, (_, i) => `Fechada ${i}`),
    ]);
  });

  // NOTE: verifier s4 on #971. Each tab of the Admin page lists its own subject's requests, with its
  // own total and pages.
  test("the deletions list keeps one subject's requests when asked, with its own total", async () => {
    const { headers } = await operatorHeaders();
    const now = Date.now();
    const people = await Promise.all(
      Array.from({ length: 3 }, (_, i) =>
        createHuman({ email: `conta${i}@example.com`, handle: `conta${i}` }),
      ),
    );
    await prisma.deletionRequest.createMany({
      data: [
        ...Array.from({ length: 4 }, (_, i) => ({
          subject: "organization" as const,
          orgId: 5000n + BigInt(i),
          subjectName: `Org ${i}`,
          requestedVia: "web" as const,
          dueAt: new Date(now + (i + 1) * 86_400_000),
        })),
        ...people.map((person, i) => ({
          subject: "account" as const,
          userId: person.id,
          requestedVia: "web" as const,
          dueAt: new Date(now + (i + 1) * 86_400_000),
        })),
      ],
    });
    type Answer = {
      data: Array<{ subject: string }>;
      total: number;
      totalPages: number;
    };
    const both = await okJson<Answer>(
      await api("/api/admin/deletions?pageSize=2", { headers }),
    );
    expect(both.total).toBe(7);
    for (const [subject, total] of [
      ["organization", 4],
      ["account", 3],
    ] as const) {
      const one = await okJson<Answer>(
        await api(`/api/admin/deletions?pageSize=2&subject=${subject}`, {
          headers,
        }),
      );
      expect([one.total, one.totalPages]).toEqual([total, 2]);
      expect(one.data.every((row) => row.subject === subject)).toBe(true);
    }
  });
});
