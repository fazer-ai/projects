import { expect, test } from "bun:test";
import {
  createGoogleUser,
  createInitialAdminFromGoogle,
} from "@/api/features/auth/auth.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { callTool, rpc, toolData, toolError } from "./helpers/mcp";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  setRole,
  withBearer,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#80 end to end, through the real app: every person has a default agent,
// agents are owned, every key belongs to an agent and sees as its owner, an `admin` key never
// outlives or outreaches its owner, and only the web session manages agents and keys. Fixtures go
// through the routes a person uses, not through the tables, wherever a route exists.

const HOUR = 60 * 60 * 1000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR);

interface Person {
  id: bigint;
  cookie: string;
}

async function person(
  handle: string,
  role: "USER" | "ADMIN" = "USER",
): Promise<Person> {
  const user = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: handle,
    role,
  });
  return { id: user.id, cookie: await sessionCookieFor(user) };
}

async function myAgents(cookie: string) {
  const res = await api("/api/v1/agents", { headers: withCookie(cookie) });
  expect(res.status).toBe(200);
  return (
    (await res.json()) as {
      data: {
        id: string;
        handle: string;
        name: string;
        isDefault: boolean;
        ownerId: string;
        deactivatedAt: string | null;
      }[];
    }
  ).data;
}

async function defaultAgentId(cookie: string): Promise<string> {
  const agent = (await myAgents(cookie)).find((a) => a.isDefault);
  if (!agent) throw new Error("no default agent");
  return agent.id;
}

async function mint(
  cookie: string,
  agentId: string,
  body: { name?: string; scopes: string[]; expiresAt?: string },
) {
  return json(
    `/api/v1/agents/${agentId}/api-keys`,
    "POST",
    { name: body.name ?? "k", ...body },
    withCookie(cookie),
  );
}

async function keyFor(
  cookie: string,
  scopes: string[] = ["read", "write"],
  expiresAt?: Date,
): Promise<{ id: string; token: string; agentId: string }> {
  const agentId = await defaultAgentId(cookie);
  const res = await mint(cookie, agentId, {
    scopes,
    expiresAt: expiresAt?.toISOString(),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { id: string; token: string };
  return { ...body, agentId };
}

async function createProject(
  headers: Record<string, string>,
  body: { title: string; isPrivate?: boolean },
) {
  const res = await json("/api/v1/projects", "POST", body, headers);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; ownerId: string | null };
}

describeIntegration("agents owned by people (#80)", () => {
  test("criterion 1: a person created by Google sign-up or first-run setup is born with exactly one default agent, in the same transaction", async () => {
    const admin = await createInitialAdminFromGoogle({
      googleId: "g-first",
      email: "Primeira@Example.com",
      name: "Maria Silva",
    });
    const user = await createGoogleUser({
      googleId: "g-second",
      email: "joao@example.com",
      name: null,
    });
    for (const [human, handle, name] of [
      [admin, "primeira-agente", "Agente de Maria"],
      [user, "joao-agente", "Agente de joao"],
    ] as const) {
      const agents = await prisma.user.findMany({
        where: { ownerId: human.id },
      });
      expect(agents).toHaveLength(1);
      expect(agents[0]).toMatchObject({
        kind: "AGENT",
        isDefaultAgent: true,
        handle,
        name,
        email: null,
      });
    }
  });

  test("criterion 1: a second default agent for the same person is refused by the database", async () => {
    const owner = await person("ana");
    await expect(
      prisma.user
        .create({
          data: {
            kind: "AGENT",
            handle: "outro-padrao",
            ownerId: owner.id,
            isDefaultAgent: true,
          },
        })
        .then((row) => row),
    ).rejects.toThrow();
    await expect(
      prisma.user
        .create({ data: { kind: "AGENT", handle: "sem-dono" } })
        .then((row) => row),
    ).rejects.toThrow();
  });

  test("criterion 2: the owner creates an agent, mints a key (token once), lists, revokes and deactivates", async () => {
    const ana = await person("ana");
    const created = await json(
      "/api/v1/agents",
      "POST",
      { handle: "n8n-da-ana", name: "n8n" },
      withCookie(ana.cookie),
    );
    expect(created.status).toBe(201);
    const agent = (await created.json()) as {
      id: string;
      ownerId: string;
      isDefault: boolean;
    };
    expect(agent.ownerId).toBe(ana.id.toString());
    expect(agent.isDefault).toBe(false);

    const list = await myAgents(ana.cookie);
    expect(list.map((a) => a.isDefault)).toEqual([true, false]);

    const minted = await mint(ana.cookie, agent.id, { scopes: ["read"] });
    expect(minted.status).toBe(201);
    expect(minted.headers.get("cache-control")).toBe("no-store");
    const key = (await minted.json()) as { id: string; token: string };

    const keys = await api(`/api/v1/agents/${agent.id}/api-keys`, {
      headers: withCookie(ana.cookie),
    });
    const keyList = (await keys.json()) as { data: Record<string, unknown>[] };
    expect(keyList.data).toHaveLength(1);
    expect(JSON.stringify(keyList)).not.toContain(key.token);

    const me = await api("/api/v1/me", { headers: withBearer(key.token) });
    expect(me.status).toBe(200);

    const deactivated = await json(
      `/api/v1/agents/${agent.id}`,
      "PATCH",
      { deactivated: true },
      withCookie(ana.cookie),
    );
    expect(deactivated.status).toBe(200);
    expect(
      (await api("/api/v1/me", { headers: withBearer(key.token) })).status,
    ).toBe(401);
    await json(
      `/api/v1/agents/${agent.id}`,
      "PATCH",
      { deactivated: false },
      withCookie(ana.cookie),
    );

    const revoked = await api(`/api/v1/agents/${agent.id}/api-keys/${key.id}`, {
      method: "DELETE",
      headers: withCookie(ana.cookie),
    });
    expect(revoked.status).toBe(200);
    expect(
      (await api("/api/v1/me", { headers: withBearer(key.token) })).status,
    ).toBe(401);
  });

  test("criterion 2: nobody sees or touches another person's agents through these routes", async () => {
    const ana = await person("ana");
    const bia = await person("bia");
    const anaAgent = await defaultAgentId(ana.cookie);
    const anaKey = await keyFor(ana.cookie);

    expect((await myAgents(bia.cookie)).map((a) => a.id)).not.toContain(
      anaAgent,
    );
    const asBia = withCookie(bia.cookie);
    const attempts = [
      api(`/api/v1/agents/${anaAgent}/api-keys`, { headers: asBia }),
      mint(bia.cookie, anaAgent, { scopes: ["read"] }),
      json(`/api/v1/agents/${anaAgent}`, "PATCH", { name: "x" }, asBia),
      api(`/api/v1/agents/${anaAgent}/api-keys/${anaKey.id}`, {
        method: "DELETE",
        headers: asBia,
      }),
    ];
    for (const res of await Promise.all(attempts)) expect(res.status).toBe(404);

    const agent = await prisma.user.findUniqueOrThrow({
      where: { id: BigInt(anaAgent) },
    });
    expect(agent.name).not.toBe("x");
    expect(
      (await api("/api/v1/me", { headers: withBearer(anaKey.token) })).status,
    ).toBe(200);
  });

  test("decision 6: agent and key management is the web session's alone; a key, even an admin one, gets 403", async () => {
    const admin = await person("chefe", "ADMIN");
    const key = await keyFor(
      admin.cookie,
      ["read", "write", "admin"],
      inHours(24),
    );
    const asKey = withBearer(key.token);
    const attempts = [
      api("/api/v1/agents", { headers: asKey }),
      json("/api/v1/agents", "POST", { handle: "clone", name: "c" }, asKey),
      json(
        `/api/v1/agents/${key.agentId}/api-keys`,
        "POST",
        { name: "clone", scopes: ["read"] },
        asKey,
      ),
      api("/api/v1/admin/agents", { headers: asKey }),
    ];
    for (const res of await Promise.all(attempts)) expect(res.status).toBe(403);
    expect(await prisma.user.count({ where: { handle: "clone" } })).toBe(0);
  });

  test("criterion 3: a key authenticates as its agent, sees exactly what its owner sees, and writes as the agent", async () => {
    const ana = await person("ana");
    const bia = await person("bia");
    const anaPrivate = await createProject(withCookie(ana.cookie), {
      title: "Privado da Ana",
      isPrivate: true,
    });
    const biaPrivate = await createProject(withCookie(bia.cookie), {
      title: "Privado da Bia",
      isPrivate: true,
    });
    const key = await keyFor(ana.cookie);
    const asAgent = withBearer(key.token);

    const me = (await (
      await api("/api/v1/me", { headers: asAgent })
    ).json()) as { user: { id: string; kind: string; ownerId: string } };
    expect(me.user).toMatchObject({
      id: key.agentId,
      kind: "AGENT",
      ownerId: ana.id.toString(),
    });

    expect(
      (await api(`/api/v1/projects/${anaPrivate.id}`, { headers: asAgent }))
        .status,
    ).toBe(200);
    expect(
      (await api(`/api/v1/projects/${biaPrivate.id}`, { headers: asAgent }))
        .status,
    ).toBe(404);

    // NOTE: decision 4: a task without a project lands in the OWNER's personal project, authored by the agent.
    const created = await json(
      "/api/v1/tasks",
      "POST",
      { title: "capturada pelo agente" },
      asAgent,
    );
    expect(created.status).toBe(201);
    const task = (await created.json()) as { id: string; projectId: string };
    const row = await prisma.task.findUniqueOrThrow({
      where: { id: BigInt(task.id) },
      include: { project: true },
    });
    expect(row.createdById.toString()).toBe(key.agentId);
    expect(row.project.kind).toBe("PERSONAL");
    expect(row.project.ownerId).toBe(ana.id);

    const activity = await prisma.activity.findFirstOrThrow({
      where: { action: "task.created", entityId: row.id },
    });
    expect(activity.actorId?.toString()).toBe(key.agentId);
    expect(activity.actorVia).toBe("API_KEY");
    expect(activity.actorKeyId?.toString()).toBe(key.id);

    // NOTE: a private project the agent creates is its owner's, so the owner sees it too.
    const agentProject = await createProject(asAgent, {
      title: "Do agente",
      isPrivate: true,
    });
    expect(agentProject.ownerId).toBe(ana.id.toString());
    expect(
      (
        await api(`/api/v1/projects/${agentProject.id}`, {
          headers: withCookie(ana.cookie),
        })
      ).status,
    ).toBe(200);
  });

  test("criterion 4: personal keys are gone: no route mints one, and a key left on a human row authenticates nobody", async () => {
    const ana = await person("ana");
    const res = await json(
      "/api/v1/me/api-keys",
      "POST",
      { name: "pessoal", scopes: ["read"] },
      withCookie(ana.cookie),
    );
    expect(res.status).toBe(404);

    const key = await keyFor(ana.cookie);
    await prisma.apiKey.update({
      where: { id: BigInt(key.id) },
      data: { userId: ana.id },
    });
    expect(
      (await api("/api/v1/me", { headers: withBearer(key.token) })).status,
    ).toBe(401);
  });

  test("criterion 5: a non-admin owner cannot mint an admin key, and never sees admin reach", async () => {
    const ana = await person("ana");
    const agentId = await defaultAgentId(ana.cookie);
    const res = await mint(ana.cookie, agentId, {
      scopes: ["read", "admin"],
      expiresAt: inHours(24).toISOString(),
    });
    expect(res.status).toBe(403);
    expect(await prisma.apiKey.count()).toBe(0);
  });

  test("criterion 5: an admin key without expiresAt, or beyond 7 days, is a 422; within 7 days it is minted", async () => {
    const admin = await person("chefe", "ADMIN");
    const agentId = await defaultAgentId(admin.cookie);
    const scopes = ["read", "admin"];
    expect((await mint(admin.cookie, agentId, { scopes })).status).toBe(422);
    expect(
      (
        await mint(admin.cookie, agentId, {
          scopes,
          expiresAt: inHours(7 * 24 + 1).toISOString(),
        })
      ).status,
    ).toBe(422);
    expect(await prisma.apiKey.count()).toBe(0);
    expect(
      (
        await mint(admin.cookie, agentId, {
          scopes,
          expiresAt: inHours(7 * 24 - 1).toISOString(),
        })
      ).status,
    ).toBe(201);
    // NOTE: read/write keys keep their old freedom: no expiry at all is fine.
    expect(
      (await mint(admin.cookie, agentId, { scopes: ["read", "write"] })).status,
    ).toBe(201);
  });

  test("decision 4: a regular key of an admin's agent has no admin reach; only the admin scope does", async () => {
    const admin = await person("chefe", "ADMIN");
    const bia = await person("bia");
    const biaPrivate = await createProject(withCookie(bia.cookie), {
      title: "Privado da Bia",
      isPrivate: true,
    });
    const regular = await keyFor(admin.cookie, ["read", "write"]);
    const adminKey = await keyFor(
      admin.cookie,
      ["read", "write", "admin"],
      inHours(24),
    );

    const reach = (token: string) =>
      api(`/api/v1/projects/${biaPrivate.id}`, { headers: withBearer(token) });
    expect((await reach(regular.token)).status).toBe(404);
    expect((await reach(adminKey.token)).status).toBe(200);
    // NOTE: the job queue is the instance operator's since fazer-ai/projects#646: a browser session
    // of an ADMIN, never a key, `admin` or not.
    for (const token of [regular.token, adminKey.token]) {
      expect(
        (await api("/api/v1/admin/jobs", { headers: withBearer(token) }))
          .status,
      ).toBe(403);
    }
  });

  test("criterion 5 and decision 5: an admin key stops working as admin the moment the owner is demoted, and comes back with the role", async () => {
    const admin = await person("chefe", "ADMIN");
    const bia = await person("bia");
    const biaPrivate = await createProject(withCookie(bia.cookie), {
      title: "Privado da Bia",
      isPrivate: true,
    });
    const key = await keyFor(
      admin.cookie,
      ["read", "write", "admin"],
      inHours(24),
    );
    // NOTE: the admin view of the organization is what `admin` reaches on a key.
    const adminView = () =>
      api(`/api/v1/projects/${biaPrivate.id}`, {
        headers: withBearer(key.token),
      });
    expect((await adminView()).status).toBe(200);

    await setRole(admin.id, "USER");
    expect((await adminView()).status).toBe(404);
    const me = (await (
      await api("/api/v1/me", { headers: withBearer(key.token) })
    ).json()) as { scopes: string[] };
    expect(me.scopes).toEqual(["read", "write"]);

    await setRole(admin.id, "ADMIN");
    expect((await adminView()).status).toBe(200);
  });

  test("decision 5: deactivating the owner turns every key of every agent of theirs into a 401, checked on the next call", async () => {
    const ana = await person("ana");
    const first = await keyFor(ana.cookie);
    const created = await json(
      "/api/v1/agents",
      "POST",
      { handle: "segundo", name: "Segundo" },
      withCookie(ana.cookie),
    );
    const second = (await created.json()) as { id: string };
    const mintedSecond = await mint(ana.cookie, second.id, {
      scopes: ["read"],
    });
    const secondKey = (await mintedSecond.json()) as { token: string };

    await prisma.user.update({
      where: { id: ana.id },
      data: { deactivatedAt: new Date() },
    });
    for (const token of [first.token, secondKey.token]) {
      expect(
        (await api("/api/v1/me", { headers: withBearer(token) })).status,
      ).toBe(401);
    }
    const keys = await prisma.apiKey.findMany();
    expect(keys.every((k) => k.revokedAt === null)).toBe(true);
  });

  test("criterion 5: the MCP admin tool is listed only for a key holding the admin scope, and refused to the others", async () => {
    const admin = await person("chefe", "ADMIN");
    const regular = await keyFor(admin.cookie, ["read", "write"]);
    const adminKey = await keyFor(
      admin.cookie,
      ["read", "write", "admin"],
      inHours(24),
    );
    const names = async (token: string) => {
      const { body } = await rpc(token, "tools/list", {});
      return (body.result as { tools: { name: string }[] }).tools.map(
        (tool) => tool.name,
      );
    };
    expect(await names(regular.token)).not.toContain("admin_agents_list");
    expect(await names(adminKey.token)).toContain("admin_agents_list");

    const refused = await rpc(regular.token, "tools/call", {
      name: "admin_agents_list",
      arguments: {},
    });
    const result = refused.body.result as {
      isError?: boolean;
      structuredContent?: { code?: string };
    };
    expect(result.isError).toBe(true);
    expect(result.structuredContent?.code).toBe("forbidden");
  });

  test("criterion 6: the admin oversight lists every agent and key with its owner, revokes any key, and stays admin-only", async () => {
    const admin = await person("chefe", "ADMIN");
    const ana = await person("ana");
    const anaKey = await keyFor(ana.cookie, ["read"]);

    const res = await api("/api/v1/admin/agents", {
      headers: withCookie(admin.cookie),
    });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as {
      data: {
        id: string;
        owner: { id: string } | null;
        apiKeys: { id: string; scopes: string[]; expiresAt: string | null }[];
      }[];
    };
    const anaAgent = data.find((a) => a.id === anaKey.agentId);
    expect(anaAgent?.owner?.id).toBe(ana.id.toString());
    expect(anaAgent?.apiKeys.map((k) => k.id)).toEqual([anaKey.id]);
    expect(JSON.stringify(data)).not.toContain(anaKey.token);
    expect(data.every((agent) => agent.owner !== null)).toBe(true);

    expect(
      (
        await api("/api/v1/admin/agents", {
          headers: withCookie(ana.cookie),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(`/api/v1/admin/api-keys/${anaKey.id}`, {
          method: "DELETE",
          headers: withCookie(ana.cookie),
        })
      ).status,
    ).toBe(403);

    const revoked = await api(`/api/v1/admin/api-keys/${anaKey.id}`, {
      method: "DELETE",
      headers: withCookie(admin.cookie),
    });
    expect(revoked.status).toBe(200);
    expect(
      (await api("/api/v1/me", { headers: withBearer(anaKey.token) })).status,
    ).toBe(401);
    const activity = await prisma.activity.findFirstOrThrow({
      where: { action: "api_key.revoked" },
    });
    expect(activity.entityId.toString()).toBe(anaKey.agentId);
    expect(activity.actorId).toBe(admin.id);
  });

  test("criterion 6: the old admin agent-creation routes are gone", async () => {
    const admin = await person("chefe", "ADMIN");
    const agentId = await defaultAgentId(admin.cookie);
    const asAdmin = withCookie(admin.cookie);
    const gone = [
      json(
        "/api/v1/admin/agents",
        "POST",
        { handle: "x1", name: "x" },
        asAdmin,
      ),
      json(`/api/v1/admin/agents/${agentId}`, "PATCH", { name: "x" }, asAdmin),
      json(
        `/api/v1/admin/agents/${agentId}/api-keys`,
        "POST",
        { name: "x", scopes: ["read"] },
        asAdmin,
      ),
    ];
    for (const res of await Promise.all(gone)) expect(res.status).toBe(404);
  });

  test("people search says whose agent an agent is", async () => {
    const ana = await person("ana");
    const res = await api("/api/v1/people?q=ana-agente", {
      headers: withCookie(ana.cookie),
    });
    const { data } = (await res.json()) as {
      data: { handle: string; owner: { handle: string } | null }[];
    };
    expect(data).toEqual([
      expect.objectContaining({
        handle: "ana-agente",
        owner: expect.objectContaining({ handle: "ana" }),
      }),
    ]);
  });
  test("decision 4: a task an agent files without project or assignee is in its owner's My tasks (no date) and counter, through REST and MCP, and nobody else's", async () => {
    const ana = await person("ana");
    const bia = await person("bia");
    const anaKey = await keyFor(ana.cookie);
    const biaKey = await keyFor(bia.cookie);
    const byAgent = await json(
      "/api/v1/tasks",
      "POST",
      { title: "pelo agente da ana" },
      withBearer(anaKey.token),
    );
    expect(byAgent.status).toBe(201);
    const task = (await byAgent.json()) as { id: string };
    const viaMcp = await toolData<{ created: { id: string } }>(
      anaKey.token,
      "task_create",
      { title: "pelo agente da ana via mcp" },
    );
    await json(
      "/api/v1/tasks",
      "POST",
      { title: "pelo agente da bia" },
      withBearer(biaKey.token),
    );
    const expected = [task.id, viaMcp.created.id].sort();

    // NOTE: fazer-ai/projects#229: the undated view is gone; My tasks' noDate group is the same cut.
    const noDateIds = async (headers: Record<string, string>) => {
      const res = await api("/api/v1/views/mine", { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: { id: string; due: string }[];
      };
      return body.data
        .filter((t) => t.due === "noDate")
        .map((t) => t.id)
        .sort();
    };
    const noDateCount = async (headers: Record<string, string>) => {
      const res = await api("/api/v1/views/counts", { headers });
      return ((await res.json()) as { noDate: number }).noDate;
    };
    expect(await noDateIds(withCookie(ana.cookie))).toEqual(expected);
    expect(await noDateCount(withCookie(ana.cookie))).toBe(2);
    // NOTE: the agent reads as its owner, so its own My tasks are the owner's.
    expect(await noDateIds(withBearer(anaKey.token))).toEqual(expected);

    const mcpMine = await toolData<{ data: { id: string; due: string }[] }>(
      anaKey.token,
      "views_mine",
    );
    expect(
      mcpMine.data
        .filter((t) => t.due === "noDate")
        .map((t) => t.id)
        .sort(),
    ).toEqual(expected);
    const mcpCounts = await toolData<{ noDate: number }>(
      anaKey.token,
      "views_counts",
    );
    expect(mcpCounts.noDate).toBe(2);

    // NOTE: another person's agent is not "me": bia's agent's task is bia's alone.
    const biaNoDate = await noDateIds(withCookie(bia.cookie));
    expect(biaNoDate).toHaveLength(1);
    expect(biaNoDate).not.toContain(task.id);

    // NOTE: the search is the same query as My tasks: `creator eq me` takes in my agents.
    const searched = await json(
      "/api/v1/tasks/search",
      "POST",
      { filter: { field: "creator", op: "eq", value: "me" } },
      withCookie(ana.cookie),
    );
    const found = (await searched.json()) as { data: { id: string }[] };
    expect(found.data.map((t) => t.id).sort()).toEqual(expected);
  });

  test("decision 5: an agent whose owner is deactivated leaves /people and can no longer be picked as an assignee or a mention", async () => {
    const ana = await person("ana");
    const bia = await person("bia");
    const created = await json(
      "/api/v1/agents",
      "POST",
      { handle: "ana-bot", name: "Bot da Ana" },
      withCookie(ana.cookie),
    );
    const bot = (await created.json()) as { id: string };
    const people = async () => {
      const res = await api("/api/v1/people?q=ana", {
        headers: withCookie(bia.cookie),
      });
      return ((await res.json()) as { data: { handle: string }[] }).data
        .map((p) => p.handle)
        .sort();
    };
    expect(await people()).toEqual(["ana", "ana-agente", "ana-bot"]);

    await prisma.user.update({
      where: { id: ana.id },
      data: { deactivatedAt: new Date() },
    });
    expect(await people()).toEqual([]);
    const total = await api("/api/v1/people", {
      headers: withCookie(bia.cookie),
    });
    const all = (await total.json()) as {
      data: { handle: string }[];
      total: number;
    };
    expect(all.data.map((p) => p.handle).sort()).toEqual(["bia", "bia-agente"]);
    expect(all.total).toBe(2);

    const assigned = await json(
      "/api/v1/tasks",
      "POST",
      { title: "para o bot", assigneeIds: [bot.id] },
      withCookie(bia.cookie),
    );
    expect(assigned.status).toBe(422);
    const mentioned = await json(
      "/api/v1/tasks",
      "POST",
      { title: "menção", description: "oi @ana-bot" },
      withCookie(bia.cookie),
    );
    expect(mentioned.status).toBe(201);
    const row = await prisma.task.findUniqueOrThrow({
      where: { id: BigInt(((await mentioned.json()) as { id: string }).id) },
    });
    expect(row.mentionUserIds).toEqual([]);
  });

  test("decision 6: a key manages no keys, not even itself: every /me/api-keys route is a 403 by Bearer, and MCP has no key tool", async () => {
    const ana = await person("ana");
    const key = await keyFor(ana.cookie);
    const sibling = await mint(ana.cookie, key.agentId, {
      name: "irma",
      scopes: ["read"],
    });
    const siblingKey = (await sibling.json()) as { id: string; token: string };
    const asKey = withBearer(key.token);

    const attempts: Array<[string, Promise<Response>]> = [
      ["GET", api("/api/v1/me/api-keys", { headers: asKey })],
      [
        "POST",
        json(
          "/api/v1/me/api-keys",
          "POST",
          { name: "x", scopes: ["read"] },
          asKey,
        ),
      ],
      [
        "DELETE self",
        api(`/api/v1/me/api-keys/${key.id}`, {
          method: "DELETE",
          headers: asKey,
        }),
      ],
      [
        "DELETE sibling",
        api(`/api/v1/me/api-keys/${siblingKey.id}`, {
          method: "DELETE",
          headers: asKey,
        }),
      ],
    ];
    for (const [label, pending] of attempts) {
      const res = await pending;
      expect(`${label}: ${res.status}`).toBe(`${label}: 403`);
      expect(((await res.json()) as { error: string }).error).toMatch(
        /web app|app web/,
      );
    }
    for (const token of [key.token, siblingKey.token]) {
      expect(
        (await api("/api/v1/me", { headers: withBearer(token) })).status,
      ).toBe(200);
    }

    const listed = (
      (await rpc(key.token, "tools/list")).body.result as {
        tools: Array<{ name: string }>;
      }
    ).tools.map((t) => t.name);
    expect(listed).not.toContain("api_key_list");
    expect(listed).not.toContain("api_key_revoke");
    expect(
      (await toolError(key.token, "api_key_revoke", { keyId: key.id })).code,
    ).toBe("unknown_tool");
    expect((await callTool(key.token, "whoami")).isError).toBeUndefined();

    // NOTE: the web session is where a leaked key is revoked.
    const revoked = await api(
      `/api/v1/agents/${key.agentId}/api-keys/${key.id}`,
      { method: "DELETE", headers: withCookie(ana.cookie) },
    );
    expect(revoked.status).toBe(200);
    expect((await api("/api/v1/me", { headers: asKey })).status).toBe(401);
  });
});
