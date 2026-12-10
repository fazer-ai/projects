import { expect, test } from "bun:test";
import { recordActivity } from "@/api/features/core/activity/activity.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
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

interface Change {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  after: unknown;
  meta: Record<string, unknown> | null;
}

async function changes(
  query: string,
  headers: Record<string, string>,
): Promise<{ data: Change[]; nextCursor: string }> {
  const res = await api(`/api/v1/changes${query}`, { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as { data: Change[]; nextCursor: string };
}

// NOTE: Activities on a USER entity (an agent's API keys, a profile, an agent's lifecycle) are the
// business of the subject, of the owner of an agent entity (fazer-ai/projects#80) and of the
// administrators. Issue #19 measured every principal with
// `read` receiving another person's key name, scopes and prefix from `/changes`.
async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
  });
  const admin = await createHuman({
    email: "admin@example.com",
    handle: "admin",
    role: "ADMIN",
  });
  return {
    gabriel,
    lucas,
    admin,
    gabrielCookie: await sessionCookieFor(gabriel),
    lucasCookie: await sessionCookieFor(lucas),
    adminCookie: await sessionCookieFor(admin),
  };
}

describeIntegration("/changes: who sees activities on a USER entity", () => {
  test("another person's key activity reaches its owner and an admin session, never a different user", async () => {
    const { gabriel, gabrielCookie, lucasCookie, adminCookie } = await people();
    const agent = await defaultAgentOf(gabriel.id);
    const key = await createKeyByCookie(gabrielCookie, {
      name: "laptop-pessoal",
      scopes: ["read"],
    });
    const revoked = await api(`/api/v1/agents/${agent.id}/api-keys/${key.id}`, {
      method: "DELETE",
      headers: withCookie(gabrielCookie),
    });
    expect(revoked.status).toBe(200);
    await ageChanges();

    const expected = ["api_key.created", "api_key.revoked"];
    for (const query of ["?since=0&entityType=USER", "?since=0"]) {
      const asLucas = await changes(query, withCookie(lucasCookie));
      expect(asLucas.data).toEqual([]);

      const asGabriel = await changes(query, withCookie(gabrielCookie));
      expect(asGabriel.data.map((c) => c.action)).toEqual(expected);
      expect(asGabriel.data[0]?.entityId).toBe(agent.id.toString());
      expect(asGabriel.data[0]?.meta?.prefix).toBe(key.prefix);

      const asAdmin = await changes(query, withCookie(adminCookie));
      expect(asAdmin.data.map((c) => c.action)).toEqual(expected);
    }
  });

  test("the admin SCOPE decides, not the role: an ADMIN's read-only key sees only its owner's own activity", async () => {
    const { gabrielCookie, admin, adminCookie } = await people();
    const adminAgent = await defaultAgentOf(admin.id);
    await createKeyByCookie(gabrielCookie, { name: "g", scopes: ["read"] });
    const adminRead = await createKeyByCookie(adminCookie, {
      name: "a",
      scopes: ["read"],
    });
    await ageChanges();

    const narrow = await changes(
      "?since=0&entityType=USER",
      withBearer(adminRead.token),
    );
    // NOTE: the key authenticates as the admin's agent, which sees as its owner but holds no
    // `admin` scope: only the owner's own agent's rows.
    expect(narrow.data.map((c) => `${c.action}:${c.entityId}`)).toEqual([
      `api_key.created:${adminAgent.id}`,
    ]);

    const session = await changes(
      "?since=0&entityType=USER",
      withCookie(adminCookie),
    );
    expect(session.data).toHaveLength(2);
  });

  test("an agent's lifecycle and keys reach its owner, the owner's agents and an admin, never a different user", async () => {
    const { lucasCookie, gabrielCookie, adminCookie } = await people();
    const created = await json(
      "/api/v1/agents",
      "POST",
      { handle: "robo", name: "Robo" },
      withCookie(lucasCookie),
    );
    expect(created.status).toBe(201);
    const agent = (await created.json()) as { id: string };
    const patched = await json(
      `/api/v1/agents/${agent.id}`,
      "PATCH",
      { name: "Robo 2" },
      withCookie(lucasCookie),
    );
    expect(patched.status).toBe(200);
    const minted = await json(
      `/api/v1/agents/${agent.id}/api-keys`,
      "POST",
      { name: "prod", scopes: ["read", "write"] },
      withCookie(lucasCookie),
    );
    expect(minted.status).toBe(201);
    const { token } = (await minted.json()) as { token: string };
    await ageChanges();

    const expected = ["agent.created", "agent.updated", "api_key.created"];
    const asOwner = await changes(
      "?since=0&entityType=USER",
      withCookie(lucasCookie),
    );
    expect(asOwner.data.map((c) => c.action)).toEqual(expected);

    const asAdmin = await changes(
      "?since=0&entityType=USER",
      withCookie(adminCookie),
    );
    expect(asAdmin.data.map((c) => c.action)).toEqual(expected);

    const asGabriel = await changes("?since=0", withCookie(gabrielCookie));
    expect(asGabriel.data).toEqual([]);

    // NOTE: the agent sees as its owner, so it reads its own entity like the owner does.
    const asAgent = await changes("?since=0", withBearer(token));
    expect(asAgent.data.map((c) => c.action)).toEqual(expected);
  });

  test("a hidden row does not surface through nextCursor: an empty filtered page answers the same cursor whether hidden rows exist or not", async () => {
    const { gabriel, gabrielCookie, lucasCookie } = await people();
    await createKeyByCookie(gabrielCookie, {
      name: "segredo",
      scopes: ["read"],
    });
    // NOTE: a later row of another type, so the high-water mark of the feed is NOT the hidden row.
    await prisma.$transaction(async (tx) => {
      await recordActivity(tx, {
        orgId: 1n,
        entityType: "TASK",
        entityId: 99n,
        actorId: gabriel.id,
        actorVia: "SYSTEM",
        // NOTE: a marker, not an action the API records; the column takes any string.
        action: "test.task" as never,
      });
    });
    await ageChanges();
    const rows = await prisma.activity.findMany({ orderBy: { id: "asc" } });
    expect(rows).toHaveLength(2);
    const hiddenId = String(rows[0]?.id);
    const lastId = String(rows[1]?.id);

    const users = await changes(
      "?since=0&entityType=USER",
      withCookie(lucasCookie),
    );
    expect(users.data).toEqual([]);
    // NOTE: before the fix this was the hidden row's id, which tells a reader filtering by USER
    // exactly when somebody else touched a key. PAGE has no rows at all and must answer the same.
    expect(users.nextCursor).not.toBe(hiddenId);
    const pages = await changes(
      "?since=0&entityType=PAGE",
      withCookie(lucasCookie),
    );
    expect(pages.data).toEqual([]);
    expect(users.nextCursor).toBe(pages.nextCursor);
    expect(users.nextCursor).toBe(lastId);

    // NOTE: and the cursor it hands out is safe to store: the owner still reads the row from 0.
    const owner = await changes(
      "?since=0&entityType=USER",
      withCookie(gabrielCookie),
    );
    expect(owner.data.map((c) => c.id)).toEqual([hiddenId]);
  });

  test("an empty filtered page never moves the cursor past a row still inside the window, nor back from where it was", async () => {
    const { gabriel, gabrielCookie, lucasCookie } = await people();
    await createKeyByCookie(gabrielCookie, {
      name: "segredo",
      scopes: ["read"],
    });
    await ageChanges();
    const [hidden] = await prisma.activity.findMany();
    // NOTE: written now, so younger than the window: the high-water mark must not count it, or a
    // row of the filtered type committing in that same instant below it would be skipped.
    await prisma.$transaction(async (tx) => {
      await recordActivity(tx, {
        orgId: 1n,
        entityType: "TASK",
        entityId: 99n,
        actorId: gabriel.id,
        actorVia: "SYSTEM",
        action: "test.task" as never,
      });
    });

    const users = await changes(
      "?since=0&entityType=USER",
      withCookie(lucasCookie),
    );
    expect(users.data).toEqual([]);
    // NOTE: the hidden row is the newest one past the window of ANY type here, so it is the
    // high-water mark: every reader, filtering by any type, gets this same number.
    expect(users.nextCursor).toBe(String(hidden?.id));

    // NOTE: a cursor past everything echoes itself, filtered or not: a poller must never rewind.
    for (const query of ["&entityType=USER", ""]) {
      const past = await changes(
        `?since=99999${query}`,
        withCookie(lucasCookie),
      );
      expect(past.nextCursor).toBe("99999");
    }
  });

  // NOTE: fazer-ai/projects#22. There used to be a window of 2,000 rows examined per read, and a
  // window all hidden answered an empty page whose cursor stopped at its last row; the feed now walks
  // past hidden rows in the query that pages, so `limit` is exact and the first read already finds
  // the row past a long hidden run.
  test("a long run of hidden rows does not hold back a visible row past it: the first read finds it", async () => {
    const { gabriel, lucas, lucasCookie } = await people();
    await prisma.activity.createMany({
      data: Array.from({ length: 2000 }, () => ({
        entityType: "USER" as const,
        entityId: gabriel.id,
        actorId: gabriel.id,
        actorVia: "SYSTEM" as const,
        action: "test.hidden",
      })),
    });
    await prisma.$transaction(async (tx) => {
      await recordActivity(tx, {
        entityType: "USER",
        entityId: lucas.id,
        actorId: lucas.id,
        actorVia: "SYSTEM",
        action: "test.own" as never,
      });
    });
    await ageChanges();

    const first = await changes(
      "?since=0&entityType=USER",
      withCookie(lucasCookie),
    );
    expect(first.data.map((c) => c.action)).toEqual(["test.own"]);
    expect(first.nextCursor).toBe(first.data[0]?.id ?? "missing");
  });

  test("chained reads with limit=1 give each person every one of their own rows exactly once and nobody else's", async () => {
    const { gabriel, gabrielCookie, lucasCookie } = await people();
    const agent = await defaultAgentOf(gabriel.id);
    for (const name of ["a", "b", "c"]) {
      await createKeyByCookie(gabrielCookie, {
        name: `g-${name}`,
        scopes: ["read"],
      });
      await createKeyByCookie(lucasCookie, {
        name: `l-${name}`,
        scopes: ["read"],
      });
    }
    await ageChanges();

    const seen: Change[] = [];
    let cursor = "0";
    for (let page = 0; page < 10; page++) {
      const res = await changes(
        `?since=${cursor}&limit=1&entityType=USER`,
        withCookie(gabrielCookie),
      );
      cursor = res.nextCursor;
      if (res.data.length === 0) break;
      seen.push(...res.data);
    }
    expect(seen.map((c) => (c.after as { name: string }).name)).toEqual([
      "g-a",
      "g-b",
      "g-c",
    ]);
    expect(seen.every((c) => c.entityId === agent.id.toString())).toBe(true);
  });
});
