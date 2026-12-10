import { expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { callTool, toolData, toolError } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  json,
  sessionCookieFor,
  setRole,
  withBearer,
  withCookie,
} from "./helpers/principals";
import { createProjectChain, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#204, the access mode as input and what the answers say about it: `access`
// on create and update (REST and MCP) with `isPrivate` as its alias, `accessFromId` on the tree and
// the detail, `audienceChanged` on a move, and the audience route behind the sharing dialog.

const BASE = "/api/v1/projects";

type Headers = Record<string, string>;
type Access = "PUBLIC" | "PRIVATE" | "INHERIT" | "RESTRICTED";

interface ProjectNode {
  id: string;
  title: string;
  parentId: string | null;
  isPrivate: boolean;
  access: Access;
  visibility: "public" | "members";
  accessFromId: string | null;
}

interface Audience {
  everyone: boolean;
  admins: boolean;
  people: Array<{
    id: string;
    handle: string;
    kind: string;
    sources: Array<{
      via: string;
      projectId: string | null;
      title: string | null;
    }>;
  }>;
}

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
  });
  const nina = await createHuman({ email: "nina@example.com", handle: "nina" });
  const admin = await createHuman({
    email: "admin@example.com",
    handle: "admin",
    role: "ADMIN",
  });
  const gabrielCookie = await sessionCookieFor(gabriel);
  const key = await createKeyByCookie(gabrielCookie, {
    name: "claude",
    scopes: ["read", "write"],
  });
  return {
    gabriel,
    lucas,
    nina,
    asGabriel: withCookie(gabrielCookie),
    asLucas: withCookie(await sessionCookieFor(lucas)),
    asNina: withCookie(await sessionCookieFor(nina)),
    asAdmin: withCookie(await sessionCookieFor(admin)),
    token: key.token,
  };
}

const create = async (headers: Headers, body: Record<string, unknown>) =>
  okJson<ProjectNode>(await json(BASE, "POST", body, headers), 201);

const createStatus = async (headers: Headers, body: Record<string, unknown>) =>
  (await json(BASE, "POST", body, headers)).status;

const patch = (headers: Headers, id: string, body: Record<string, unknown>) =>
  json(`${BASE}/${id}`, "PATCH", body, headers);

const move = async (headers: Headers, id: string, parentId: string | null) =>
  okJson<ProjectNode & { audienceChanged: boolean }>(
    await json(`${BASE}/${id}/move`, "POST", { parentId }, headers),
  );

const detail = async (headers: Headers, id: string) =>
  okJson<ProjectNode>(await api(`${BASE}/${id}`, { headers }));

async function treeById(headers: Headers): Promise<Map<string, ProjectNode>> {
  const tree = await okJson<{ data: ProjectNode[] }>(
    await api(`${BASE}/tree`, { headers }),
  );
  return new Map(tree.data.map((node) => [node.id, node]));
}

const audience = async (headers: Headers, id: string) =>
  okJson<Audience>(await api(`${BASE}/${id}/audience`, { headers }));

describeIntegration("project access as input and in the answers (#204)", () => {
  test("access at the root is PUBLIC or PRIVATE, and INHERIT or RESTRICTED there is a 422", async () => {
    const { asGabriel } = await people();
    const open = await create(asGabriel, { title: "Open", access: "PUBLIC" });
    const closed = await create(asGabriel, {
      title: "Closed",
      access: "PRIVATE",
    });
    expect([open.access, open.isPrivate]).toEqual(["PUBLIC", false]);
    expect([closed.access, closed.isPrivate]).toEqual(["PRIVATE", true]);
    for (const access of ["INHERIT", "RESTRICTED"]) {
      expect(await createStatus(asGabriel, { title: "X", access })).toBe(422);
    }
  });

  test("below a private parent, INHERIT inherits, RESTRICTED and PRIVATE restrict, and PUBLIC is a 422", async () => {
    const { asGabriel, asNina } = await people();
    const a = await create(asGabriel, { title: "A", access: "PRIVATE" });
    const inherit = await create(asGabriel, {
      title: "I",
      parentId: a.id,
      access: "INHERIT",
    });
    const restricted = await create(asGabriel, {
      title: "R",
      parentId: a.id,
      access: "RESTRICTED",
    });
    const privateBelow = await create(asGabriel, {
      title: "P",
      parentId: a.id,
      access: "PRIVATE",
    });
    expect([inherit.access, inherit.isPrivate]).toEqual(["INHERIT", false]);
    expect([restricted.access, restricted.isPrivate]).toEqual([
      "RESTRICTED",
      true,
    ]);
    expect(privateBelow.access).toBe("RESTRICTED");
    expect(
      await createStatus(asGabriel, {
        title: "Pub",
        parentId: a.id,
        access: "PUBLIC",
      }),
    ).toBe(422);
    expect(
      await createStatus(asGabriel, {
        title: "Pub",
        parentId: inherit.id,
        access: "PUBLIC",
      }),
    ).toBe(422);
    expect(
      (await api(`${BASE}/${inherit.id}`, { headers: asNina })).status,
    ).toBe(404);
  });

  test("PUBLIC below a chain that is public all the way up is accepted as INHERIT", async () => {
    const { asGabriel, asNina } = await people();
    const r = await create(asGabriel, { title: "R" });
    const s = await create(asGabriel, {
      title: "S",
      parentId: r.id,
      access: "PUBLIC",
    });
    expect([s.access, s.visibility]).toEqual(["INHERIT", "public"]);
    expect((await api(`${BASE}/${s.id}`, { headers: asNina })).status).toBe(
      200,
    );
  });

  test("access and isPrivate together must agree, or it is a 422", async () => {
    const { asGabriel } = await people();
    expect(
      await createStatus(asGabriel, {
        title: "X",
        access: "PRIVATE",
        isPrivate: false,
      }),
    ).toBe(422);
    const agreed = await create(asGabriel, {
      title: "Y",
      access: "PRIVATE",
      isPrivate: true,
    });
    expect(agreed.access).toBe("PRIVATE");
    const child = await create(asGabriel, {
      title: "Z",
      parentId: agreed.id,
      access: "INHERIT",
      isPrivate: false,
    });
    expect(child.access).toBe("INHERIT");
    expect(
      (
        await patch(asGabriel, child.id, {
          access: "RESTRICTED",
          isPrivate: false,
        })
      ).status,
    ).toBe(422);
  });

  test("PATCH access follows the same rules at the project's place, and needs the owner or an admin", async () => {
    const { asGabriel, asLucas, asNina, asAdmin, lucas } = await people();
    const a = await create(asGabriel, {
      title: "A",
      access: "PRIVATE",
      memberIds: [lucas.id.toString()],
    });
    const b = await create(asGabriel, { title: "B", parentId: a.id });

    // NOTE: lucas sees B only as a member of A: an inherited member may not change its access.
    expect((await patch(asLucas, b.id, { access: "RESTRICTED" })).status).toBe(
      403,
    );
    expect((await patch(asLucas, b.id, { isPrivate: true })).status).toBe(403);
    expect((await patch(asGabriel, b.id, { access: "PUBLIC" })).status).toBe(
      422,
    );
    expect((await patch(asGabriel, a.id, { access: "INHERIT" })).status).toBe(
      422,
    );

    const restricted = await okJson<ProjectNode>(
      await patch(asGabriel, b.id, { access: "RESTRICTED" }),
    );
    expect([restricted.access, restricted.isPrivate]).toEqual([
      "RESTRICTED",
      true,
    ]);
    expect((await api(`${BASE}/${b.id}`, { headers: asLucas })).status).toBe(
      404,
    );
    const back = await okJson<ProjectNode>(
      await patch(asAdmin, b.id, { access: "INHERIT" }),
    );
    expect(back.access).toBe("INHERIT");

    const opened = await okJson<ProjectNode>(
      await patch(asGabriel, a.id, { access: "PUBLIC" }),
    );
    expect(opened.access).toBe("PUBLIC");
    expect((await api(`${BASE}/${b.id}`, { headers: asNina })).status).toBe(
      200,
    );
  });

  test("the personal project refuses any change of access", async () => {
    const { asGabriel, gabriel } = await people();
    await api(`${BASE}/tree`, { headers: asGabriel });
    const inbox = await prisma.project.findFirstOrThrow({
      where: { kind: "PERSONAL", ownerId: gabriel.id },
    });
    for (const access of ["PUBLIC", "INHERIT", "RESTRICTED"]) {
      expect(
        (await patch(asGabriel, inbox.id.toString(), { access })).status,
      ).toBe(422);
    }
  });

  test("MCP project_create and project_update take access with the same rules", async () => {
    const { token, asNina } = await people();
    const { created: a } = await toolData<{ created: ProjectNode }>(
      token,
      "project_create",
      { title: "A", access: "PRIVATE" },
    );
    const { created: b } = await toolData<{ created: ProjectNode }>(
      token,
      "project_create",
      { title: "B", parentId: a.id, access: "RESTRICTED" },
    );
    expect([a.access, b.access]).toEqual(["PRIVATE", "RESTRICTED"]);
    const refused = await toolError(token, "project_create", {
      title: "C",
      parentId: a.id,
      access: "PUBLIC",
    });
    expect(refused.code).toBe("unprocessable");
    const { after } = await toolData<{ after: ProjectNode }>(
      token,
      "project_update",
      { projectId: b.id, access: "INHERIT" },
    );
    expect(after.access).toBe("INHERIT");
    const conflict = await toolError(token, "project_update", {
      projectId: b.id,
      access: "RESTRICTED",
      isPrivate: false,
    });
    expect(conflict.code).toBe("unprocessable");
    expect((await api(`${BASE}/${b.id}`, { headers: asNina })).status).toBe(
      404,
    );
  });

  test("accessFromId names the nearest private ancestor or the public root, only when the reader sees it", async () => {
    const { asGabriel, asNina, nina, token } = await people();
    const a = await create(asGabriel, { title: "A", access: "PRIVATE" });
    const b = await create(asGabriel, {
      title: "B",
      parentId: a.id,
      memberIds: [nina.id.toString()],
    });
    const c = await create(asGabriel, { title: "C", parentId: b.id });
    const r = await create(asGabriel, { title: "R" });
    const s = await create(asGabriel, { title: "S", parentId: r.id });
    const t = await create(asGabriel, { title: "T", parentId: s.id });
    const u = await create(asGabriel, {
      title: "U",
      parentId: s.id,
      access: "RESTRICTED",
    });

    const tree = await treeById(asGabriel);
    const from = (id: string) => tree.get(id)?.accessFromId;
    expect(from(a.id)).toBeNull();
    expect(from(b.id)).toBe(a.id);
    expect(from(c.id)).toBe(a.id);
    expect(from(r.id)).toBeNull();
    expect(from(s.id)).toBe(r.id);
    expect(from(t.id)).toBe(r.id);
    expect(from(u.id)).toBeNull();
    expect((await detail(asGabriel, c.id)).accessFromId).toBe(a.id);
    expect((await detail(asGabriel, t.id)).accessFromId).toBe(r.id);

    // NOTE: nina sees B and C as a member of B, never A: the field does not name it to her.
    const ninaTree = await treeById(asNina);
    expect(ninaTree.get(b.id)?.accessFromId).toBeNull();
    expect(ninaTree.get(c.id)?.accessFromId).toBeNull();
    expect((await detail(asNina, c.id)).accessFromId).toBeNull();

    const mcp = await toolData<{ data: ProjectNode[] }>(token, "projects_tree");
    expect(mcp.data.find((node) => node.id === c.id)?.accessFromId).toBe(a.id);
  });

  // NOTE: Codex r7 on #213. `accessFromId` names an ancestor only to a reader who sees it, so a
  // recorded `before` must not carry it: a narrower key replaying an admin key's write would get
  // the id of a private ancestor it cannot see.
  test("an MCP replay by a narrower key never hands it a hidden accessFromId", async () => {
    const { asLucas, nina } = await people();
    const chefe = await setRole(nina.id, "ADMIN");
    const cookie = await sessionCookieFor(chefe);
    const wide = await createKeyByCookie(cookie, {
      name: "admin",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const narrow = await createKeyByCookie(cookie, {
      name: "plain",
      scopes: ["read", "write"],
    });
    // NOTE: lucas's private A, which only the admin scope shows nina, and B inheriting it, where
    // nina is a member: the narrower key sees B and not A.
    const a = await create(asLucas, { title: "A", access: "PRIVATE" });
    const b = await create(asLucas, {
      title: "B",
      parentId: a.id,
      memberIds: [nina.id.toString()],
    });
    const call = { projectId: b.id, title: "B2", idempotencyKey: "r7" };

    const first = await toolData<{
      before: Record<string, unknown>;
      after: ProjectNode;
    }>(wide.token, "project_update", call);
    expect(first.after.accessFromId).toBe(a.id);
    expect(first.before).not.toHaveProperty("accessFromId");

    const replayed = await callTool(narrow.token, "project_update", call);
    expect(replayed._meta).toEqual({ idempotentReplayed: true });
    const narrowed = replayed.structuredContent as {
      before: Record<string, unknown>;
      after: ProjectNode;
    };
    expect(narrowed.before).not.toHaveProperty("accessFromId");
    expect(narrowed.before).not.toHaveProperty("canManage");
    expect(narrowed.after.accessFromId).toBeNull();
    expect(JSON.stringify(replayed.structuredContent)).not.toContain(
      `"accessFromId":"${a.id}"`,
    );
  });

  // NOTE: Codex r9 on #213. A move can leave a project more than `MAX_TREE_DEPTH` levels below its
  // root; the walk that finds the root of a public chain must still reach it.
  test("accessFromId names the public root of a project more than 1000 levels down", async () => {
    const { asGabriel, gabriel } = await people();
    const chain = await createProjectChain(gabriel.id, 1010, "D");
    const root = (chain[0] as bigint).toString();
    const deepest = (chain.at(-1) as bigint).toString();
    expect((await detail(asGabriel, deepest)).accessFromId).toBe(root);
    expect((await treeById(asGabriel)).get(deepest)?.accessFromId).toBe(root);
  }, 120_000);

  // NOTE: Codex r12 on #213. Who sees a project is counted the same way everywhere: active humans,
  // an agent seeing as its owner. Two private branches with the same people and different agent
  // members are the same audience, so a move between them changes nothing for anyone.
  test("a move between branches that differ only in an agent member changes no audience and records no access change", async () => {
    const { asGabriel, lucas, nina } = await people();
    const agent = (await defaultAgentOf(nina.id)).id.toString();
    const lucasId = lucas.id.toString();
    const one = await create(asGabriel, {
      title: "Um",
      access: "PRIVATE",
      memberIds: [lucasId, agent],
    });
    const two = await create(asGabriel, {
      title: "Dois",
      access: "PRIVATE",
      memberIds: [lucasId],
    });
    const p = await create(asGabriel, { title: "P", parentId: one.id });
    const below = await create(asGabriel, { title: "Abaixo", parentId: p.id });

    const moved = await move(asGabriel, p.id, two.id);
    expect(moved.audienceChanged).toBe(false);
    expect(
      await prisma.activity.count({
        where: {
          action: "project.access_changed",
          entityId: { in: [BigInt(p.id), BigInt(below.id)] },
        },
      }),
    ).toBe(0);
    const row = await prisma.activity.findFirstOrThrow({
      where: { action: "project.moved", entityId: BigInt(p.id) },
    });
    expect(row.meta).toBeNull();
  });

  test("a move says whether the people who can see the project changed, in REST and MCP", async () => {
    const { asGabriel, token } = await people();
    const open = await create(asGabriel, { title: "Open" });
    const other = await create(asGabriel, { title: "Other" });
    const closed = await create(asGabriel, {
      title: "Closed",
      access: "PRIVATE",
    });
    const p = await create(asGabriel, { title: "P", parentId: open.id });
    const r = await create(asGabriel, {
      title: "R",
      parentId: open.id,
      access: "RESTRICTED",
    });

    expect((await move(asGabriel, p.id, closed.id)).audienceChanged).toBe(true);
    expect((await move(asGabriel, p.id, open.id)).audienceChanged).toBe(true);
    expect((await move(asGabriel, p.id, other.id)).audienceChanged).toBe(false);
    expect((await move(asGabriel, r.id, closed.id)).audienceChanged).toBe(
      false,
    );

    const moved = await toolData<{
      after: ProjectNode;
      audienceChanged: boolean;
    }>(token, "project_move", { projectId: p.id, parentId: closed.id });
    expect(moved.audienceChanged).toBe(true);
    expect(moved.after.parentId).toBe(closed.id);
    const stayed = await toolData<{ audienceChanged: boolean }>(
      token,
      "project_move",
      { projectId: r.id, parentId: open.id },
    );
    expect(stayed.audienceChanged).toBe(false);
  });

  test("the audience lists who sees a project and why, naming only ancestors the reader can see", async () => {
    const { asGabriel, asNina, asAdmin, gabriel, lucas, nina } = await people();
    const a = await create(asGabriel, {
      title: "A",
      access: "PRIVATE",
      memberIds: [lucas.id.toString()],
    });
    const b = await create(asGabriel, {
      title: "B",
      parentId: a.id,
      memberIds: [nina.id.toString()],
    });

    const seen = await audience(asGabriel, b.id);
    expect(seen.everyone).toBe(false);
    expect(seen.admins).toBe(true);
    const by = new Map(seen.people.map((person) => [person.handle, person]));
    expect(by.get("gabriel")?.id).toBe(gabriel.id.toString());
    // NOTE: creating a private project enrolls its author, so gabriel is also a member of A.
    expect(by.get("gabriel")?.sources.map((s) => s.via)).toEqual([
      "owner",
      "ancestorOwner",
      "ancestorMember",
    ]);
    expect(by.get("lucas")?.sources).toEqual([
      { via: "ancestorMember", projectId: a.id, title: "A" },
    ]);
    expect(by.get("nina")?.sources).toEqual([
      { via: "member", projectId: null, title: null },
    ]);
    expect(by.has("admin")).toBe(false);

    const ninaView = await audience(asNina, b.id);
    const lucasForNina = ninaView.people.find(
      (person) => person.handle === "lucas",
    );
    expect(lucasForNina?.sources).toEqual([
      { via: "ancestorMember", projectId: null, title: null },
    ]);
    expect(
      (await api(`${BASE}/${a.id}/audience`, { headers: asNina })).status,
    ).toBe(404);

    const open = await create(asGabriel, { title: "Open" });
    expect((await audience(asAdmin, open.id)).everyone).toBe(true);
  });

  // NOTE: Codex r8 on #213. The audience is exactly who can open the project, by the rule of
  // `privacyWhere`: over a matrix of shapes (a private root, an inheriting and a restricted child,
  // an inheriting child of a public root), every active person it lists opens it and every other
  // active non-admin person gets a 404, unless the project is public. An agent sees as its owner, so
  // an agent's own membership lists nobody and an agent is never listed; a deactivated member is
  // not listed either.
  test("the audience lists exactly the people who can open the project, and never an agent", async () => {
    const human = async (handle: string) => {
      const user = await createHuman({
        email: `${handle}@example.com`,
        handle,
      });
      return {
        user,
        cookie: await sessionCookieFor(user),
        agentId: (await defaultAgentOf(user.id)).id.toString(),
      };
    };
    const g = await human("gabi");
    const l = await human("lia");
    const n = await human("noel");
    const d = await human("dora");
    const m = await human("malu");
    const x = await human("xavi");
    const k = await human("kaio");
    const o = await human("olga");
    await createHuman({
      email: "chefe@example.com",
      handle: "chefe",
      role: "ADMIN",
    });
    const asG = withCookie(g.cookie);
    const a = await create(asG, {
      title: "A",
      access: "PRIVATE",
      memberIds: [l.user.id.toString(), n.agentId, d.user.id.toString()],
    });
    const b = await create(asG, {
      title: "B",
      parentId: a.id,
      memberIds: [m.user.id.toString(), x.agentId],
    });
    const c = await create(asG, {
      title: "C",
      parentId: a.id,
      access: "RESTRICTED",
      memberIds: [k.user.id.toString()],
    });
    const p = await create(asG, { title: "P" });
    const q = await create(asG, {
      title: "Q",
      parentId: p.id,
      memberIds: [o.agentId],
    });
    await prisma.user.update({
      where: { id: d.user.id },
      data: { deactivatedAt: new Date() },
    });

    const active = [g, l, n, m, x, k, o];
    for (const project of [a, b, c, p, q]) {
      const seen = await audience(asG, project.id);
      const listed = new Set(seen.people.map((person) => person.id));
      expect(seen.people.every((person) => person.kind === "HUMAN")).toBe(true);
      expect(listed.has(d.user.id.toString())).toBe(false);
      for (const person of active) {
        const status = (
          await api(`${BASE}/${project.id}`, {
            headers: withCookie(person.cookie),
          })
        ).status;
        const expected =
          seen.everyone || listed.has(person.user.id.toString()) ? 200 : 404;
        expect([project.title, person.user.handle, status]).toEqual([
          project.title,
          person.user.handle,
          expected,
        ]);
      }
    }
    expect(
      (await audience(asG, a.id)).people.map((person) => person.handle).sort(),
    ).toEqual(["gabi", "lia"]);
    expect(
      (await audience(asG, b.id)).people.map((person) => person.handle).sort(),
    ).toEqual(["gabi", "lia", "malu"]);

    // NOTE: noel's agent is a member of A, noel is not: the agent sees as noel and gets a 404.
    const key = await createKeyByCookie(n.cookie, {
      name: "claude",
      scopes: ["read"],
    });
    expect(
      (await api(`${BASE}/${a.id}`, { headers: withBearer(key.token) })).status,
    ).toBe(404);
  });

  test("the audience of a personal project is its owner, with no admin", async () => {
    const { asGabriel, gabriel } = await people();
    await api(`${BASE}/tree`, { headers: asGabriel });
    const inbox = await prisma.project.findFirstOrThrow({
      where: { kind: "PERSONAL", ownerId: gabriel.id },
    });
    const seen = await audience(asGabriel, inbox.id.toString());
    expect(seen.admins).toBe(false);
    expect(seen.everyone).toBe(false);
    expect(seen.people.map((person) => person.handle)).toEqual(["gabriel"]);
  });
});
