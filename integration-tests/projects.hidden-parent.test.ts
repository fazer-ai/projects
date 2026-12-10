import { expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { toolData } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#264. A reader who sees a sub-project but not its parent got the parent's
// id as `parentId` in the tree, the detail, MCP and the `/changes` payloads. For them the project is
// a root (`parentId: null`); whoever sees the parent still gets its real id.

const BASE = "/api/v1/projects";

type Headers = Record<string, string>;

interface ProjectNode {
  id: string;
  title: string;
  parentId: string | null;
  parentVisibility: "public" | "members" | null;
  access: string;
  path?: Array<{ id: string; title: string }>;
}

interface Change {
  entityType: string;
  entityId: string;
  action: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  meta: Record<string, unknown> | null;
  redacted: boolean;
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
  const lucasCookie = await sessionCookieFor(lucas);
  return {
    lucas,
    nina,
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(lucasCookie),
    asNina: withCookie(await sessionCookieFor(nina)),
    asAdmin: withCookie(await sessionCookieFor(admin)),
    lucasToken: async () =>
      (await createKeyByCookie(lucasCookie, { name: "k", scopes: ["read"] }))
        .token,
  };
}

const createProject = async (
  headers: Headers,
  body: Record<string, unknown>,
): Promise<ProjectNode> =>
  okJson<ProjectNode>(await json(BASE, "POST", body, headers), 201);

const patchProject = (
  headers: Headers,
  id: string,
  body: Record<string, unknown>,
) => json(`${BASE}/${id}`, "PATCH", body, headers);

async function tree(headers: Headers): Promise<Map<string, ProjectNode>> {
  const body = await okJson<{ data: ProjectNode[] }>(
    await api(`${BASE}/tree`, { headers }),
  );
  return new Map(body.data.map((node) => [node.id, node]));
}

async function detail(headers: Headers, id: string): Promise<ProjectNode> {
  return okJson<ProjectNode>(await api(`${BASE}/${id}`, { headers }));
}

async function projectChanges(headers: Headers): Promise<Change[]> {
  await ageChanges();
  const body = await okJson<{ data: Change[] }>(
    await api("/api/v1/changes?since=0&limit=500", { headers }),
  );
  return body.data.filter((change) => change.entityType === "PROJECT");
}

// NOTE: every parent a project activity can name in its payload.
function namedIds(change: Change): unknown[] {
  return [
    change.before?.parentId,
    change.after?.parentId,
    change.meta?.mergedFromId,
    change.meta?.causedBy,
  ];
}

describeIntegration("a parent the reader cannot see (#264)", () => {
  test("a member of an inheriting child of a private root gets it as a root, in the tree, the detail and MCP", async () => {
    const { asGabriel, asLucas, asAdmin, lucas, lucasToken } = await people();
    const a = await createProject(asGabriel, { title: "A", isPrivate: true });
    const b = await createProject(asGabriel, {
      title: "B",
      parentId: a.id,
      memberIds: [lucas.id.toString()],
    });
    expect(b.access).toBe("INHERIT");

    const lucasTree = await tree(asLucas);
    expect(lucasTree.has(a.id)).toBe(false);
    expect(lucasTree.get(b.id)?.parentId).toBeNull();
    expect(lucasTree.get(b.id)?.parentVisibility).toBe("members");
    const seen = await detail(asLucas, b.id);
    expect(seen.parentId).toBeNull();
    expect(seen.path).toEqual([]);

    const mcp = await toolData<{ data: ProjectNode[] }>(
      await lucasToken(),
      "projects_tree",
    );
    expect(mcp.data.find((node) => node.id === b.id)?.parentId).toBeNull();
    expect(mcp.data.some((node) => node.id === a.id)).toBe(false);

    for (const who of [asGabriel, asAdmin]) {
      expect((await tree(who)).get(b.id)?.parentId).toBe(a.id);
      expect((await detail(who, b.id)).parentId).toBe(a.id);
    }
  });

  test("three levels: each reader gets the parent only when they see it", async () => {
    const { asGabriel, asLucas, asNina, lucas, nina } = await people();
    const a = await createProject(asGabriel, { title: "A", isPrivate: true });
    const b = await createProject(asGabriel, {
      title: "B",
      parentId: a.id,
      memberIds: [lucas.id.toString()],
    });
    const c = await createProject(asGabriel, {
      title: "C",
      parentId: b.id,
      memberIds: [nina.id.toString()],
    });
    const d = await createProject(asGabriel, {
      title: "D",
      parentId: c.id,
      isPrivate: true,
      memberIds: [nina.id.toString()],
    });

    const lucasTree = await tree(asLucas);
    expect(lucasTree.get(b.id)?.parentId).toBeNull();
    expect(lucasTree.get(c.id)?.parentId).toBe(b.id);
    expect(lucasTree.has(d.id)).toBe(false);

    const ninaTree = await tree(asNina);
    expect(ninaTree.has(b.id)).toBe(false);
    expect(ninaTree.get(c.id)?.parentId).toBeNull();
    expect(ninaTree.get(d.id)?.parentId).toBe(c.id);
    expect((await detail(asNina, c.id)).parentId).toBeNull();
    expect((await detail(asNina, d.id)).parentId).toBe(c.id);

    const gabrielTree = await tree(asGabriel);
    expect(gabrielTree.get(b.id)?.parentId).toBe(a.id);
    expect(gabrielTree.get(c.id)?.parentId).toBe(b.id);
    expect(gabrielTree.get(d.id)?.parentId).toBe(c.id);
  });

  // NOTE: an archived parent is one the reader sees, only left out of the default tree: it is still
  // named, and the client shows the child at the root because it did not receive the parent.
  test("an archived parent the reader can see is still named", async () => {
    const { asGabriel, asLucas } = await people();
    const p = await createProject(asGabriel, { title: "P" });
    const q = await createProject(asGabriel, { title: "Q", parentId: p.id });
    expect(
      (await json(`${BASE}/${p.id}/archive`, "POST", {}, asGabriel)).status,
    ).toBe(200);
    const lucasTree = await tree(asLucas);
    expect(lucasTree.has(p.id)).toBe(false);
    expect(lucasTree.get(q.id)?.parentId).toBe(p.id);
  });

  test("the parent comes back with a membership that lets the reader see it, and goes with it", async () => {
    const { asGabriel, asNina, nina } = await people();
    const a = await createProject(asGabriel, { title: "A", isPrivate: true });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });
    const c = await createProject(asGabriel, {
      title: "C",
      parentId: b.id,
      memberIds: [nina.id.toString()],
    });
    expect((await tree(asNina)).get(c.id)?.parentId).toBeNull();

    const added = await patchProject(asGabriel, a.id, {
      addMemberIds: [nina.id.toString()],
    });
    expect(added.status).toBe(200);
    const withA = await tree(asNina);
    expect(withA.get(b.id)?.parentId).toBe(a.id);
    expect(withA.get(c.id)?.parentId).toBe(b.id);
    expect((await detail(asNina, c.id)).parentId).toBe(b.id);

    const removed = await patchProject(asGabriel, a.id, {
      removeMemberIds: [nina.id.toString()],
    });
    expect(removed.status).toBe(200);
    const withoutA = await tree(asNina);
    expect(withoutA.has(b.id)).toBe(false);
    expect(withoutA.get(c.id)?.parentId).toBeNull();
    expect((await detail(asNina, c.id)).parentId).toBeNull();
  });

  test("/changes names in a project's activity only the projects its reader can see", async () => {
    const { asGabriel, asLucas, lucas } = await people();
    const a = await createProject(asGabriel, { title: "A", isPrivate: true });
    const p = await createProject(asGabriel, { title: "P" });
    const b = await createProject(asGabriel, {
      title: "B",
      parentId: a.id,
      memberIds: [lucas.id.toString()],
    });
    const moves = [p.id, a.id];
    for (const parentId of moves) {
      const res = await json(
        `${BASE}/${b.id}/move`,
        "POST",
        { parentId },
        asGabriel,
      );
      expect(res.status).toBe(200);
    }
    // NOTE: a change of the private root's people reaches B's access, and the row names A as its
    // cause; then a sibling created first under A renumbers B.
    expect(
      (await patchProject(asGabriel, a.id, { isPrivate: false })).status,
    ).toBe(200);
    expect(
      (await patchProject(asGabriel, a.id, { isPrivate: true })).status,
    ).toBe(200);

    // NOTE: a private project merged into P hands its child over: the child's row names where it
    // came from (`meta.mergedFromId`), a project Lucas never saw.
    const x = await createProject(asGabriel, { title: "X", isPrivate: true });
    const y = await createProject(asGabriel, {
      title: "Y",
      parentId: x.id,
      memberIds: [lucas.id.toString()],
    });
    expect(
      (await json(`${BASE}/${x.id}/merge`, "POST", { intoId: p.id }, asGabriel))
        .status,
    ).toBe(200);

    const gabrielRows = await projectChanges(asGabriel);
    expect(
      gabrielRows.some(
        (change) => change.entityId === b.id && change.meta?.causedBy === a.id,
      ),
    ).toBe(true);
    expect(
      gabrielRows.some(
        (change) =>
          change.entityId === y.id && change.meta?.mergedFromId === x.id,
      ),
    ).toBe(true);

    const lucasRows = (await projectChanges(asLucas)).filter(
      (change) => change.entityId !== a.id && !change.redacted,
    );
    const onB = lucasRows.filter((change) => change.entityId === b.id);
    expect(onB.map((change) => change.action)).toEqual(
      expect.arrayContaining(["project.created", "project.moved"]),
    );
    const created = onB.find((change) => change.action === "project.created");
    expect(created?.after?.parentId).toBeNull();
    const [toP, toA] = onB.filter(
      (change) => change.action === "project.moved",
    );
    expect(toP?.before?.parentId).toBeNull();
    expect(toP?.after?.parentId).toBe(p.id);
    expect(toA?.before?.parentId).toBe(p.id);
    expect(toA?.after?.parentId).toBeNull();
    for (const change of lucasRows) {
      expect(namedIds(change)).not.toContain(a.id);
      expect(namedIds(change)).not.toContain(x.id);
    }
    const handedOver = lucasRows.find(
      (change) => change.entityId === y.id && change.action === "project.moved",
    );
    expect(handedOver?.meta?.mergedFromId).toBeNull();
    expect(handedOver?.after?.parentId).toBe(p.id);

    const gabrielOnB = (await projectChanges(asGabriel)).filter(
      (change) => change.entityId === b.id,
    );
    expect(
      gabrielOnB.find((change) => change.action === "project.created")?.after
        ?.parentId,
    ).toBe(a.id);
    expect(
      gabrielOnB.filter((change) => change.action === "project.moved").at(-1)
        ?.after?.parentId,
    ).toBe(a.id);
  });

  // NOTE: an MCP write replays the `before` the first call recorded, and the same agent may replay
  // it with a narrower key: an admin-scoped key saw the private parent, the write-only key does not.
  test("an MCP write's recorded before names the parent only for a key that can see it", async () => {
    const admin = await createHuman({
      email: "root@example.com",
      handle: "root",
      role: "ADMIN",
    });
    const gabriel = await createHuman({
      email: "g2@example.com",
      handle: "g2",
    });
    const asGabriel = withCookie(await sessionCookieFor(gabriel));
    const adminCookie = await sessionCookieFor(admin);
    const a = await createProject(asGabriel, { title: "A", isPrivate: true });
    const b = await createProject(asGabriel, {
      title: "B",
      parentId: a.id,
      memberIds: [admin.id.toString()],
    });
    const wide = await createKeyByCookie(adminCookie, {
      name: "wide",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const narrow = await createKeyByCookie(adminCookie, {
      name: "narrow",
      scopes: ["read", "write"],
    });
    const args = { projectId: b.id, title: "B2", idempotencyKey: "same-264" };
    const first = await toolData<{ before: ProjectNode }>(
      wide.token,
      "project_update",
      args,
    );
    expect(first.before.parentId).toBe(a.id);
    const replay = await toolData<{ before: ProjectNode; after: ProjectNode }>(
      narrow.token,
      "project_update",
      args,
    );
    expect(replay.before.parentId).toBeNull();
    expect(replay.after.parentId).toBeNull();
  });
});
