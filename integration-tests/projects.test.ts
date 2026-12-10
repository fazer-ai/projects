import { expect, test } from "bun:test";
import { defaultWorkflowId } from "@/api/features/tasks/statuses/statuses.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  completeTask,
  createProjectChain,
  createTask,
  deleteTask,
  okJson,
  patchTask,
  reopenTask,
  statusNamed,
} from "./helpers/tasks";

const BASE = "/api/v1/projects";

type Headers = Record<string, string>;

interface ProjectNode {
  id: string;
  title: string;
  kind: "STANDARD" | "PERSONAL";
  parentId: string | null;
  parentVisibility: "public" | "members" | null;
  color: string | null;
  isPrivate: boolean;
  archivedAt: string | null;
  mergedIntoId: string | null;
  sortOrder: number;
  openCount: number;
  subtreeOpenCount?: number;
  hasClosedTasks: boolean;
  memberIds: string[];
  canManage: boolean;
}

interface ProjectDetail extends ProjectNode {
  description: string | null;
  ownerId: string | null;
  path: Array<{
    id: string;
    title: string;
    color: string | null;
    icon: { kind: string };
  }>;
}

interface Change {
  id: string;
  actor: { id: string; handle: string; kind: string } | null;
  via: string;
  action: string;
  entityType: string;
  entityId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  meta: Record<string, unknown> | null;
}

async function createProject(
  headers: Headers,
  body: Record<string, unknown>,
): Promise<ProjectDetail> {
  const res = await json(BASE, "POST", body, headers);
  if (res.status !== 201) {
    throw new Error(
      `project creation failed: ${res.status} ${await res.text()}`,
    );
  }
  return (await res.json()) as ProjectDetail;
}

async function readTree(headers: Headers, query = ""): Promise<ProjectNode[]> {
  const res = await api(`${BASE}/tree${query}`, { headers });
  if (res.status !== 200) {
    throw new Error(`tree failed: ${res.status} ${await res.text()}`);
  }
  return ((await res.json()) as { data: ProjectNode[] }).data;
}

const getProject = (headers: Headers, id: string) =>
  api(`${BASE}/${id}`, { headers });
const patchProject = (headers: Headers, id: string, body: unknown) =>
  json(`${BASE}/${id}`, "PATCH", body, headers);
const moveProject = (headers: Headers, id: string, body: unknown) =>
  json(`${BASE}/${id}/move`, "POST", body, headers);
const mergeProject = (headers: Headers, id: string, intoId: string) =>
  json(`${BASE}/${id}/merge`, "POST", { intoId }, headers);
const archiveProject = (headers: Headers, id: string) =>
  api(`${BASE}/${id}/archive`, { method: "POST", headers });
const unarchiveProject = (headers: Headers, id: string) =>
  api(`${BASE}/${id}/unarchive`, { method: "POST", headers });
const deleteProject = (headers: Headers, id: string, body?: unknown) =>
  body === undefined
    ? api(`${BASE}/${id}`, { method: "DELETE", headers })
    : json(`${BASE}/${id}`, "DELETE", body, headers);

async function detail(headers: Headers, id: string): Promise<ProjectDetail> {
  const res = await getProject(headers, id);
  if (res.status !== 200) {
    throw new Error(`get failed: ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as ProjectDetail;
}

const node = (nodes: ProjectNode[], id: string) =>
  nodes.find((n) => n.id === id);

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
    name: "Lucas",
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
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(await sessionCookieFor(lucas)),
    asAdmin: withCookie(await sessionCookieFor(admin)),
  };
}

// NOTE: An agent of the person whose session `asOwner` is (fazer-ai/projects#80): created and
// credentialed by its owner, through the owner's routes. It sees what the owner sees.
async function agentWithKey(asOwner: Headers, handle: string) {
  const created = await json(
    "/api/v1/agents",
    "POST",
    { handle, name: handle },
    asOwner,
  );
  expect(created.status).toBe(201);
  const agent = (await created.json()) as { id: string };
  const minted = await json(
    `/api/v1/agents/${agent.id}/api-keys`,
    "POST",
    { name: "agent-key", scopes: ["read", "write"] },
    asOwner,
  );
  expect(minted.status).toBe(201);
  const { token } = (await minted.json()) as { token: string };
  return { id: agent.id, headers: withBearer(token) };
}

const inADay = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

// NOTE: A key of the person's default agent. An `admin` key always carries an expiry (7 days at
// most), so one is given whenever the scopes ask for it.
async function mintKey(asPerson: Headers, scopes: string[]) {
  const { token } = await createKeyByCookie(asPerson.Cookie as string, {
    name: scopes.join("-"),
    scopes,
    ...(scopes.includes("admin") ? { expiresAt: inADay() } : {}),
  });
  return withBearer(token);
}

async function changesFor(headers: Headers): Promise<Change[]> {
  const res = await api("/api/v1/changes?since=0&limit=500", { headers });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Change[] }).data;
}

// NOTE: Polls until at least `count` backends of this database are blocked on a lock, so the
// concurrency test orders its steps by a signal and never by a sleep.
async function waitForLockWaiters(count: number, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `;
    if ((row?.waiting ?? 0) >= count) return;
    await Bun.sleep(20);
  }
  throw new Error(`fewer than ${count} backends blocked on a lock`);
}

describeIntegration("projects through the real app", () => {
  test("a three-level tree comes back flat, with the right parents, in the sidebar's order, and the deepest node's path", async () => {
    const { asGabriel } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });
    const c = await createProject(asGabriel, { title: "C", parentId: b.id });
    const d = await createProject(asGabriel, { title: "D" });
    await createProject(asGabriel, { title: "E", parentId: d.id });

    // NOTE: "last sibling + 1024": the first root is 1024, the second 2048, and a first child
    // starts its own sequence.
    expect(a.sortOrder).toBe(1024);
    expect(d.sortOrder).toBe(2048);
    expect(b.sortOrder).toBe(1024);
    expect(a.kind).toBe("STANDARD");
    expect(a.isPrivate).toBe(false);

    const tree = await readTree(asGabriel);
    expect(node(tree, a.id)?.parentId).toBeNull();
    expect(node(tree, b.id)?.parentId).toBe(a.id);
    expect(node(tree, c.id)?.parentId).toBe(b.id);
    expect(node(tree, c.id)?.openCount).toBe(0);
    // NOTE: fazer-ai/projects#581. The personal project first, then each project followed by its
    // subtree, so a client listing the answer as it comes puts a sub-project under its parent.
    expect(tree.map((n) => n.title)).toEqual([
      "Pessoal",
      "A",
      "B",
      "C",
      "D",
      "E",
    ]);

    const deepest = await detail(asGabriel, c.id);
    expect(deepest.path).toEqual([
      { id: a.id, title: "A", color: null, icon: { kind: "color" } },
      { id: b.id, title: "B", color: null, icon: { kind: "color" } },
    ]);
    expect(deepest.description).toBeNull();
    expect((await detail(asGabriel, a.id)).path).toEqual([]);
  });

  // NOTE: fazer-ai/projects#581, Codex r1 on #584. A project whose parent the reader does not get is
  // a root, and ties among the roots go by title like everywhere else, not by the hidden parent.
  test("a sub-project of an archived parent is a root of the tree, its tie in sortOrder broken by title", async () => {
    const { asGabriel } = await people();
    const zulu = await createProject(asGabriel, { title: "Zulu" });
    const shelf = await createProject(asGabriel, { title: "Prateleira" });
    const alpha = await createProject(asGabriel, {
      title: "Alpha",
      parentId: shelf.id,
    });
    expect(zulu.sortOrder).toBe(alpha.sortOrder);
    expect((await archiveProject(asGabriel, shelf.id)).status).toBe(200);
    expect((await readTree(asGabriel)).map((n) => n.title)).toEqual([
      "Pessoal",
      "Alpha",
      "Zulu",
    ]);
  });

  test("a move into the project's own subtree is a 422 that changes nothing; a move to the root before a sibling reorders", async () => {
    const { asGabriel } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });
    const c = await createProject(asGabriel, { title: "C", parentId: b.id });
    const before = await readTree(asGabriel);

    expect(
      (await moveProject(asGabriel, a.id, { parentId: c.id })).status,
    ).toBe(422);
    expect(
      (await moveProject(asGabriel, a.id, { parentId: a.id })).status,
    ).toBe(422);
    expect(await readTree(asGabriel)).toEqual(before);

    const moved = await moveProject(asGabriel, c.id, {
      parentId: null,
      beforeId: a.id,
    });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as ProjectDetail).parentId).toBeNull();

    const after = await readTree(asGabriel);
    const cNode = node(after, c.id);
    const aNode = node(after, a.id);
    expect(cNode?.parentId).toBeNull();
    expect(cNode?.sortOrder).toBeLessThan(aNode?.sortOrder ?? 0);
    expect(
      after
        .filter((n) => n.parentId === null && n.kind === "STANDARD")
        .map((n) => n.title),
    ).toEqual(["C", "A"]);

    // NOTE: no beforeId appends at the end of the new siblings.
    expect(
      (await moveProject(asGabriel, b.id, { parentId: null })).status,
    ).toBe(200);
    expect(
      (await readTree(asGabriel))
        .filter((n) => n.parentId === null && n.kind === "STANDARD")
        .map((n) => n.title),
    ).toEqual(["C", "A", "B"]);

    // NOTE: a beforeId that is not a sibling under the target parent is refused, not ignored.
    const other = await createProject(asGabriel, {
      title: "O",
      parentId: a.id,
    });
    expect(
      (
        await moveProject(asGabriel, c.id, {
          parentId: null,
          beforeId: other.id,
        })
      ).status,
    ).toBe(422);
  });

  test("merging re-parents the children to the target and leaves the source as an archived redirect", async () => {
    const { asGabriel, gabriel } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });
    const c = await createProject(asGabriel, { title: "C", parentId: b.id });

    // NOTE: A is B's parent, so merging A into B would hand B's subtree to itself.
    expect((await mergeProject(asGabriel, a.id, b.id)).status).toBe(422);
    expect((await mergeProject(asGabriel, b.id, b.id)).status).toBe(422);

    const merged = await mergeProject(asGabriel, b.id, a.id);
    expect(merged.status).toBe(200);

    expect((await detail(asGabriel, c.id)).parentId).toBe(a.id);
    const source = await detail(asGabriel, b.id);
    expect(source.mergedIntoId).toBe(a.id);
    expect(source.archivedAt).not.toBeNull();

    expect(node(await readTree(asGabriel), b.id)).toBeUndefined();
    const withArchived = await readTree(asGabriel, "?includeArchived=true");
    expect(node(withArchived, b.id)?.mergedIntoId).toBe(a.id);

    // NOTE: a merged project is a redirect, not a place: it cannot be merged again nor receive a
    // merge, and it cannot be unarchived back into the tree.
    const d = await createProject(asGabriel, { title: "D" });
    expect((await mergeProject(asGabriel, b.id, d.id)).status).toBe(422);
    expect((await mergeProject(asGabriel, d.id, b.id)).status).toBe(422);
    expect((await unarchiveProject(asGabriel, b.id)).status).toBe(422);

    await ageChanges();
    const feed = await changesFor(asGabriel);
    const mergedRow = feed.find(
      (ch) => ch.action === "project.merged" && ch.entityId === b.id,
    );
    expect(mergedRow?.meta).toEqual({ intoId: a.id, movedTasks: 0 });
    expect(mergedRow?.actor?.id).toBe(gabriel.id.toString());
    expect(mergedRow?.via).toBe("WEB");
    const childMoved = feed.find(
      (ch) => ch.action === "project.moved" && ch.entityId === c.id,
    );
    expect(childMoved?.before).toMatchObject({ parentId: b.id });
    expect(childMoved?.after).toMatchObject({ parentId: a.id });
  });

  test("a private project is invisible to a non-member on every route, in the tree and in /changes, until they are added", async () => {
    const { asGabriel, asLucas, gabriel, lucas } = await people();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const target = await createProject(asLucas, { title: "Alvo" });
    expect(secret.memberIds).toEqual([gabriel.id.toString()]);

    expect((await getProject(asLucas, secret.id)).status).toBe(404);
    expect(node(await readTree(asLucas), secret.id)).toBeUndefined();
    // NOTE: invisible means 404 everywhere, never a 403 that confirms the id exists.
    expect(
      (await patchProject(asLucas, secret.id, { title: "x" })).status,
    ).toBe(404);
    expect(
      (await moveProject(asLucas, secret.id, { parentId: null })).status,
    ).toBe(404);
    expect((await mergeProject(asLucas, secret.id, target.id)).status).toBe(
      404,
    );
    expect((await mergeProject(asLucas, target.id, secret.id)).status).toBe(
      404,
    );
    expect((await archiveProject(asLucas, secret.id)).status).toBe(404);
    expect((await unarchiveProject(asLucas, secret.id)).status).toBe(404);
    expect((await deleteProject(asLucas, secret.id)).status).toBe(404);
    expect(
      (await json(BASE, "POST", { title: "sub", parentId: secret.id }, asLucas))
        .status,
    ).toBe(404);
    expect(
      (await moveProject(asLucas, target.id, { parentId: secret.id })).status,
    ).toBe(404);

    await ageChanges();
    expect(
      (await changesFor(asLucas)).filter((ch) => ch.entityId === secret.id),
    ).toEqual([]);

    const added = await patchProject(asGabriel, secret.id, {
      addMemberIds: [lucas.id.toString()],
    });
    expect(added.status).toBe(200);
    expect(((await added.json()) as ProjectDetail).memberIds.sort()).toEqual(
      [gabriel.id.toString(), lucas.id.toString()].sort(),
    );

    expect((await getProject(asLucas, secret.id)).status).toBe(200);
    expect(node(await readTree(asLucas), secret.id)?.isPrivate).toBe(true);
    await ageChanges();
    const seen = (await changesFor(asLucas))
      .filter((ch) => ch.entityId === secret.id)
      .map((ch) => ch.action);
    expect(seen).toEqual(["project.created", "project.member_added"]);
  });

  // NOTE: A member-only PATCH leaves the project's own scalar fields untouched, which used to skip
  // `tx.project.update` entirely and leave `updatedAt` stuck on the project's last SCALAR change,
  // even though the PATCH plainly changed the project (its membership did). `updatedAt` is not
  // itself exposed by the API, so this reads it straight from the database.
  test("a member-only PATCH still advances the project's updatedAt", async () => {
    const { lucas, asGabriel } = await people();
    const project = await createProject(asGabriel, {
      title: "P",
      isPrivate: true,
    });
    const before = await prisma.project.findUniqueOrThrow({
      where: { id: BigInt(project.id) },
    });

    await Bun.sleep(5);
    expect(
      (
        await patchProject(asGabriel, project.id, {
          addMemberIds: [lucas.id.toString()],
        })
      ).status,
    ).toBe(200);
    const afterAdd = await prisma.project.findUniqueOrThrow({
      where: { id: BigInt(project.id) },
    });
    expect(afterAdd.updatedAt.getTime()).toBeGreaterThan(
      before.updatedAt.getTime(),
    );

    await Bun.sleep(5);
    expect(
      (
        await patchProject(asGabriel, project.id, {
          removeMemberIds: [lucas.id.toString()],
        })
      ).status,
    ).toBe(200);
    const afterRemove = await prisma.project.findUniqueOrThrow({
      where: { id: BigInt(project.id) },
    });
    expect(afterRemove.updatedAt.getTime()).toBeGreaterThan(
      afterAdd.updatedAt.getTime(),
    );
  });

  test("a private, ownerless project's activity stays out of another viewer's feed", async () => {
    // NOTE: `ownerId` is nullable in the schema (see prisma/schema.prisma); no API path produces
    // this today, so the scenario is set up directly against the database. SQL's `owner_id = $1`
    // is NULL, not false, for a row with no owner, and negating a NULL stays NULL: `privacyWhere`
    // used unnegated (a direct GET) already excludes a NULL row from a positive match, but the feed
    // once NEGATED the whole predicate to build its exclusion list, and a NULL there was excluded
    // from THAT list too (a `WHERE` treats NULL the same as false either way), so the project fell
    // out of the hidden list while staying invisible to a direct GET. The feed's predicate is now
    // `privacySql`, positive and null-safe (fazer-ai/projects#22).
    const { asGabriel, asLucas } = await people();
    const secret = await createProject(asGabriel, {
      title: "Secret",
      isPrivate: true,
    });
    await prisma.project.update({
      where: { id: BigInt(secret.id) },
      data: { ownerId: null },
    });

    expect((await getProject(asLucas, secret.id)).status).toBe(404);

    await ageChanges();
    const leaked = (await changesFor(asLucas)).filter(
      (ch) => ch.entityId === secret.id,
    );
    expect(leaked).toEqual([]);
  });

  test("a deleted PUBLIC project's activity still reaches a different viewer's feed", async () => {
    // NOTE: the feed's project predicate filters by privacy only, not by deletion (see the note on
    // its `registerVisibleEntities("PROJECT", ...)`): `project.deleted` is exactly the line a client
    // caching the tree needs. A predicate that also checked `deleted_at`, as `visibleWhere` does,
    // would hide a deleted PUBLIC project from every OTHER viewer too, even though nothing about its
    // own privacy ever changed.
    const { asGabriel, asLucas } = await people();
    const pub = await createProject(asGabriel, { title: "Público" });
    expect((await deleteProject(asGabriel, pub.id)).status).toBe(200);

    await ageChanges();
    const seen = (await changesFor(asLucas))
      .filter((ch) => ch.entityId === pub.id)
      .map((ch) => ch.action);
    expect(seen).toEqual(["project.created", "project.deleted"]);
  });

  test("an agent sees exactly what its owner sees: the owner's private projects and Inbox, never a private project only the agent is a member of", async () => {
    const { asGabriel, asLucas, lucas } = await people();
    const agent = await agentWithKey(asLucas, "robo");
    const open = await createProject(asGabriel, { title: "Aberto" });
    const closed = await createProject(asGabriel, {
      title: "Fechado",
      isPrivate: true,
    });
    const agentOnly = await createProject(asGabriel, {
      title: "Só o agente",
      isPrivate: true,
      memberIds: [agent.id],
    });
    const withOwner = await createProject(asGabriel, {
      title: "Com o dono",
      isPrivate: true,
      memberIds: [lucas.id.toString()],
    });
    const ownersOwn = await createProject(asLucas, {
      title: "Do dono",
      isPrivate: true,
    });

    // NOTE: the owner's first read of the tree is what creates their Inbox.
    await readTree(asLucas);
    const tree = await readTree(agent.headers);
    expect(node(tree, open.id)).toBeDefined();
    expect(node(tree, withOwner.id)).toBeDefined();
    expect(node(tree, ownersOwn.id)).toBeDefined();
    expect(node(tree, closed.id)).toBeUndefined();
    // NOTE: never more than the owner: the agent's own membership reaches nothing.
    expect(node(tree, agentOnly.id)).toBeUndefined();
    expect((await getProject(agent.headers, closed.id)).status).toBe(404);
    expect((await getProject(agent.headers, agentOnly.id)).status).toBe(404);
    // NOTE: the Inbox in the agent's tree is its owner's; the agent never gets one of its own.
    const inboxes = tree.filter((n) => n.kind === "PERSONAL");
    expect(inboxes).toHaveLength(1);
    const ownerInbox = await prisma.project.findFirstOrThrow({
      where: { kind: "PERSONAL", ownerId: lucas.id },
    });
    expect(inboxes[0]?.id).toBe(ownerInbox.id.toString());
    expect(
      await prisma.project.count({
        where: { kind: "PERSONAL", ownerId: BigInt(agent.id) },
      }),
    ).toBe(0);
  });

  test("a restricted child seen by someone who does not see its private parent comes as a root to them (#264)", async () => {
    const { asGabriel, asLucas, lucas } = await people();
    const parent = await createProject(asGabriel, {
      title: "Privado",
      isPrivate: true,
    });
    // NOTE: fazer-ai/projects#204: an inheriting child would be hidden with its parent; a child
    // restricted to people who include Lucas is the one way he sees it without the parent.
    const child = await createProject(asGabriel, {
      title: "Filho restrito",
      parentId: parent.id,
      isPrivate: true,
      memberIds: [lucas.id.toString()],
    });

    const tree = await readTree(asLucas);
    expect(node(tree, parent.id)).toBeUndefined();
    // NOTE: fazer-ai/projects#264: the id of a parent Lucas cannot open is not his to receive.
    expect(node(tree, child.id)?.parentId).toBeNull();
    expect(node(tree, child.id)?.parentVisibility).toBe("members");
    expect(node(await readTree(asGabriel), child.id)?.parentId).toBe(parent.id);
    // NOTE: the path lists VISIBLE ancestors only.
    expect((await detail(asLucas, child.id)).path).toEqual([]);
    expect((await detail(asGabriel, child.id)).path).toEqual([
      { id: parent.id, title: "Privado", color: null, icon: { kind: "color" } },
    ]);
  });

  test("an admin sees every private project but nobody's Inbox, and an admin's key sees as an admin only with the admin scope", async () => {
    const { asGabriel, asAdmin, admin } = await people();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    expect(secret.memberIds).not.toContain(admin.id.toString());

    expect(node(await readTree(asAdmin), secret.id)?.isPrivate).toBe(true);
    expect((await getProject(asAdmin, secret.id)).status).toBe(200);

    const mint = (scopes: string[]) => mintKey(asAdmin, scopes);
    // NOTE: "admin" is the credential's scope, not the person's role: a key the admin minted
    // without it is a narrower view, which is what minting a narrower key is for.
    const narrow = await mint(["read", "write"]);
    expect(node(await readTree(narrow), secret.id)).toBeUndefined();
    expect((await getProject(narrow, secret.id)).status).toBe(404);
    const full = await mint(["read", "write", "admin"]);
    expect((await getProject(full, secret.id)).status).toBe(200);
  });

  test("canManage tells each reader whether they may delete the project or change who sees it", async () => {
    const { asGabriel, asLucas, asAdmin } = await people();
    const x = await createProject(asGabriel, { title: "X" });
    expect(x.canManage).toBe(true);

    expect(node(await readTree(asGabriel), x.id)?.canManage).toBe(true);
    expect(node(await readTree(asLucas), x.id)?.canManage).toBe(false);
    expect((await detail(asLucas, x.id)).canManage).toBe(false);
    expect(node(await readTree(asAdmin), x.id)?.canManage).toBe(true);

    // NOTE: the same rule the writes apply: the admin SCOPE, not the person's role.
    const mint = (scopes: string[]) => mintKey(asAdmin, scopes);
    const narrow = await mint(["read", "write"]);
    expect(node(await readTree(narrow), x.id)?.canManage).toBe(false);
    expect((await deleteProject(narrow, x.id)).status).toBe(403);
    const full = await mint(["read", "write", "admin"]);
    expect(node(await readTree(full), x.id)?.canManage).toBe(true);

    expect((await deleteProject(asLucas, x.id)).status).toBe(403);
    expect(
      (await patchProject(asLucas, x.id, { isPrivate: true })).status,
    ).toBe(403);
  });

  test("hasClosedTasks stays true once every task is closed, even though openCount reads 0", async () => {
    const { asGabriel } = await people();
    const empty = await createProject(asGabriel, { title: "Empty" });
    const closedOnly = await createProject(asGabriel, { title: "ClosedOnly" });
    const task = await createTask(asGabriel, {
      title: "only task",
      projectId: closedOnly.id,
    });

    expect(node(await readTree(asGabriel), empty.id)?.openCount).toBe(0);
    expect(node(await readTree(asGabriel), empty.id)?.hasClosedTasks).toBe(
      false,
    );
    expect((await detail(asGabriel, empty.id)).hasClosedTasks).toBe(false);

    await okJson(await completeTask(asGabriel, task.id));
    expect(node(await readTree(asGabriel), closedOnly.id)?.openCount).toBe(0);
    expect(node(await readTree(asGabriel), closedOnly.id)?.hasClosedTasks).toBe(
      true,
    );
    expect((await detail(asGabriel, closedOnly.id)).hasClosedTasks).toBe(true);

    await okJson(await reopenTask(asGabriel, task.id));
    expect(node(await readTree(asGabriel), closedOnly.id)?.hasClosedTasks).toBe(
      false,
    );
  });

  test("changing privacy or members needs the owner or an admin; making it private enrolls the author", async () => {
    const { asGabriel, asLucas, asAdmin, gabriel, lucas, admin } =
      await people();
    const x = await createProject(asGabriel, { title: "X" });

    const refused = await patchProject(asLucas, x.id, { isPrivate: true });
    expect(refused.status).toBe(403);
    expect(
      (
        await patchProject(asLucas, x.id, {
          addMemberIds: [lucas.id.toString()],
        })
      ).status,
    ).toBe(403);
    expect((await detail(asGabriel, x.id)).isPrivate).toBe(false);
    // NOTE: anything else is open to whoever sees the project.
    expect((await patchProject(asLucas, x.id, { title: "X2" })).status).toBe(
      200,
    );

    const byOwner = await patchProject(asGabriel, x.id, { isPrivate: true });
    expect(byOwner.status).toBe(200);
    const privateX = (await byOwner.json()) as ProjectDetail;
    expect(privateX.isPrivate).toBe(true);
    expect(privateX.memberIds).toContain(gabriel.id.toString());

    const y = await createProject(asGabriel, { title: "Y" });
    const byAdmin = await patchProject(asAdmin, y.id, { isPrivate: true });
    expect(byAdmin.status).toBe(200);
    expect(((await byAdmin.json()) as ProjectDetail).memberIds).toEqual([
      admin.id.toString(),
    ]);
    // NOTE: the owner still sees it without being a member.
    expect((await getProject(asGabriel, y.id)).status).toBe(200);
    expect((await getProject(asLucas, y.id)).status).toBe(404);
  });

  test("members: a full replacement, a conflicting patch and an unknown user", async () => {
    const { asGabriel, lucas, admin } = await people();
    const p = await createProject(asGabriel, { title: "P", isPrivate: true });

    const replaced = await patchProject(asGabriel, p.id, {
      memberIds: [lucas.id.toString(), admin.id.toString()],
    });
    expect(replaced.status).toBe(200);
    expect(((await replaced.json()) as ProjectDetail).memberIds.sort()).toEqual(
      [lucas.id.toString(), admin.id.toString()].sort(),
    );

    expect(
      (
        await patchProject(asGabriel, p.id, {
          memberIds: [lucas.id.toString()],
          addMemberIds: [admin.id.toString()],
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await patchProject(asGabriel, p.id, {
          addMemberIds: [lucas.id.toString()],
          removeMemberIds: [lucas.id.toString()],
        })
      ).status,
    ).toBe(422);
    expect(
      (await patchProject(asGabriel, p.id, { addMemberIds: ["999999"] }))
        .status,
    ).toBe(422);

    const removed = await patchProject(asGabriel, p.id, {
      removeMemberIds: [admin.id.toString()],
    });
    expect(((await removed.json()) as ProjectDetail).memberIds).toEqual([
      lucas.id.toString(),
    ]);
  });

  test("the first tree read creates the caller's personal project exactly once, and nobody else sees it, not even an admin", async () => {
    const { asGabriel, asLucas, asAdmin, gabriel } = await people();
    const inboxesOf = (ownerId: bigint) =>
      prisma.project.count({ where: { kind: "PERSONAL", ownerId } });

    expect(await inboxesOf(gabriel.id)).toBe(0);
    const first = await readTree(asGabriel);
    const inbox = first.find((n) => n.kind === "PERSONAL");
    expect(inbox?.title).toBe("Pessoal");
    expect(inbox?.isPrivate).toBe(true);
    expect(inbox?.parentId).toBeNull();
    await readTree(asGabriel);
    expect(await inboxesOf(gabriel.id)).toBe(1);

    const lucasTree = await readTree(asLucas);
    expect(lucasTree.filter((n) => n.kind === "PERSONAL")).toHaveLength(1);
    expect(node(lucasTree, inbox?.id ?? "")).toBeUndefined();
    expect((await getProject(asLucas, inbox?.id ?? "")).status).toBe(404);

    const adminTree = await readTree(asAdmin);
    expect(node(adminTree, inbox?.id ?? "")).toBeUndefined();
    expect((await getProject(asAdmin, inbox?.id ?? "")).status).toBe(404);

    // NOTE: concurrent first reads race to create it; the partial unique index settles the race.
    const maria = await createHuman({
      email: "maria@example.com",
      handle: "maria",
    });
    const asMaria = withCookie(await sessionCookieFor(maria));
    await Promise.all(Array.from({ length: 5 }, () => readTree(asMaria)));
    expect(await inboxesOf(maria.id)).toBe(1);
  });

  test("the Inbox cannot be moved, merged, archived, deleted, made public or given children", async () => {
    const { asGabriel } = await people();
    const inbox = (await readTree(asGabriel)).find(
      (n) => n.kind === "PERSONAL",
    ) as ProjectNode;
    const a = await createProject(asGabriel, { title: "A" });

    expect(
      (await moveProject(asGabriel, inbox.id, { parentId: a.id })).status,
    ).toBe(422);
    expect(
      (await moveProject(asGabriel, inbox.id, { parentId: null })).status,
    ).toBe(422);
    expect((await mergeProject(asGabriel, inbox.id, a.id)).status).toBe(422);
    expect((await mergeProject(asGabriel, a.id, inbox.id)).status).toBe(422);
    expect((await archiveProject(asGabriel, inbox.id)).status).toBe(422);
    expect((await unarchiveProject(asGabriel, inbox.id)).status).toBe(422);
    expect((await deleteProject(asGabriel, inbox.id)).status).toBe(422);
    expect(
      (await moveProject(asGabriel, a.id, { parentId: inbox.id })).status,
    ).toBe(422);
    expect(
      (
        await json(
          BASE,
          "POST",
          { title: "sub", parentId: inbox.id },
          asGabriel,
        )
      ).status,
    ).toBe(422);
    expect(
      (await patchProject(asGabriel, inbox.id, { isPrivate: false })).status,
    ).toBe(422);

    const row = await prisma.project.findUniqueOrThrow({
      where: { id: BigInt(inbox.id) },
    });
    expect(row.archivedAt).toBeNull();
    expect(row.deletedAt).toBeNull();
    expect(row.isPrivate).toBe(true);
    expect(row.parentId).toBeNull();
  });

  test("deleting refuses a project with sub-projects, needs the owner, and soft-deletes a leaf", async () => {
    const { asGabriel, asLucas } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });

    expect((await deleteProject(asGabriel, a.id)).status).toBe(422);
    expect((await deleteProject(asLucas, b.id)).status).toBe(403);
    expect((await deleteProject(asGabriel, b.id)).status).toBe(200);

    expect(node(await readTree(asGabriel), b.id)).toBeUndefined();
    expect((await getProject(asGabriel, b.id)).status).toBe(404);
    const row = await prisma.project.findUniqueOrThrow({
      where: { id: BigInt(b.id) },
    });
    expect(row.deletedAt).not.toBeNull();

    // NOTE: a deleted child no longer blocks its parent.
    expect((await deleteProject(asGabriel, a.id)).status).toBe(200);
    expect((await deleteProject(asGabriel, a.id)).status).toBe(404);
  });

  test("a partial PATCH changes only what it names, null clears, and a patch that changes nothing records nothing", async () => {
    const { asGabriel } = await people();
    const x = await createProject(asGabriel, {
      title: "X",
      description: "hello **world**",
    });

    const colored = await patchProject(asGabriel, x.id, { color: "#FF0000" });
    expect(colored.status).toBe(200);
    const afterColor = (await colored.json()) as ProjectDetail;
    expect(afterColor.color).toBe("#ff0000");
    expect(afterColor.title).toBe("X");
    expect(afterColor.description).toBe("hello **world**");
    expect(afterColor.isPrivate).toBe(false);

    const cleared = (await (
      await patchProject(asGabriel, x.id, { description: null })
    ).json()) as ProjectDetail;
    expect(cleared.description).toBeNull();
    expect(cleared.color).toBe("#ff0000");

    expect((await patchProject(asGabriel, x.id, {})).status).toBe(200);
    expect((await patchProject(asGabriel, x.id, { title: "X" })).status).toBe(
      200,
    );
    expect(
      (await patchProject(asGabriel, x.id, { color: "not-a-color" })).status,
    ).toBe(422);

    const rows = await prisma.activity.findMany({
      where: { entityType: "PROJECT", entityId: BigInt(x.id) },
      orderBy: { id: "asc" },
    });
    expect(rows.map((r) => r.action)).toEqual([
      "project.created",
      "project.updated",
      "project.updated",
    ]);
    expect(rows[1]?.before).toEqual({ color: null });
    expect(rows[1]?.after).toEqual({ color: "#ff0000" });
    expect(rows[2]?.before).toEqual({ description: "hello **world**" });
    expect(rows[2]?.after).toEqual({ description: null });
  });

  test("archiving is idempotent and leaves the children alone; unarchiving brings the project back", async () => {
    const { asGabriel } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });

    expect((await archiveProject(asGabriel, a.id)).status).toBe(200);
    expect((await archiveProject(asGabriel, a.id)).status).toBe(200);
    const tree = await readTree(asGabriel);
    expect(node(tree, a.id)).toBeUndefined();
    expect(node(tree, b.id)?.archivedAt).toBeNull();
    expect(node(tree, b.id)?.parentId).toBe(a.id);

    expect((await unarchiveProject(asGabriel, a.id)).status).toBe(200);
    expect((await unarchiveProject(asGabriel, a.id)).status).toBe(200);
    expect(node(await readTree(asGabriel), a.id)?.archivedAt).toBeNull();

    const actions = (
      await prisma.activity.findMany({
        where: { entityType: "PROJECT", entityId: BigInt(a.id) },
        orderBy: { id: "asc" },
      })
    ).map((r) => r.action);
    expect(actions).toEqual([
      "project.created",
      "project.archived",
      "project.unarchived",
    ]);
  });

  test("every mutation lands in /changes with the right verb, actor and channel", async () => {
    const { asGabriel, gabriel, lucas } = await people();
    const agent = await agentWithKey(asGabriel, "robo");
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B" });
    const d = await createProject(asGabriel, { title: "D" });
    await patchProject(asGabriel, a.id, { title: "A2" });
    await moveProject(asGabriel, d.id, { parentId: a.id });
    await archiveProject(asGabriel, d.id);
    await unarchiveProject(asGabriel, d.id);
    await patchProject(asGabriel, a.id, {
      addMemberIds: [lucas.id.toString()],
    });
    await patchProject(asGabriel, a.id, {
      removeMemberIds: [lucas.id.toString()],
    });
    await mergeProject(asGabriel, b.id, a.id);
    await deleteProject(asGabriel, d.id);
    const byAgent = await createProject(agent.headers, { title: "Do agente" });

    await ageChanges();
    const feed = (await changesFor(asGabriel)).filter(
      (ch) => ch.entityType === "PROJECT",
    );
    const mine = feed.filter((ch) => ch.entityId !== byAgent.id);
    expect(new Set(mine.map((ch) => ch.action))).toEqual(
      new Set([
        "project.created",
        "project.updated",
        "project.moved",
        "project.archived",
        "project.unarchived",
        "project.member_added",
        "project.member_removed",
        "project.merged",
        "project.deleted",
      ]),
    );
    for (const ch of mine) {
      expect(ch.via).toBe("WEB");
      expect(ch.actor?.id).toBe(gabriel.id.toString());
    }
    const memberAdded = mine.find((ch) => ch.action === "project.member_added");
    expect(memberAdded?.meta).toEqual({ userId: lucas.id.toString() });

    const agentRows = feed.filter((ch) => ch.entityId === byAgent.id);
    expect(agentRows.map((ch) => ch.action)).toEqual(["project.created"]);
    expect(agentRows[0]?.via).toBe("API_KEY");
    expect(agentRows[0]?.actor).toMatchObject({
      id: agent.id,
      handle: "robo",
      kind: "AGENT",
    });
  });

  test("the same Idempotency-Key creates one project and replays the response", async () => {
    const { asGabriel } = await people();
    const headers = { ...asGabriel, "Idempotency-Key": "proj-1" };
    const body = { title: "Uma vez só" };

    const first = await json(BASE, "POST", body, headers);
    const second = await json(BASE, "POST", body, headers);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(await first.json());
    expect(await prisma.project.count({ where: { title: "Uma vez só" } })).toBe(
      1,
    );
    expect(
      await prisma.activity.count({ where: { action: "project.created" } }),
    ).toBe(1);

    const reused = await json(BASE, "POST", { title: "Outro" }, headers);
    expect(reused.status).toBe(422);
  });

  test("two concurrent moves that would close a cycle are serialized: one lands, the other is a 422", async () => {
    const { PROJECT_TREE_LOCK_KEY } = await import(
      "@/api/features/tasks/projects/projects.service"
    );
    const { asGabriel } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B" });

    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROJECT_TREE_LOCK_KEY}::bigint)`;
        markHeld();
        await released;
      },
      { timeout: 20_000 },
    );
    await held;

    // NOTE: both moves pass their cycle check against the tree as it is now; only the tree lock
    // makes the second one look again after the first has committed.
    const first = moveProject(asGabriel, a.id, { parentId: b.id });
    const second = moveProject(asGabriel, b.id, { parentId: a.id });
    await waitForLockWaiters(2);
    release();
    await holder;

    const statuses = [(await first).status, (await second).status].sort();
    expect(statuses).toEqual([200, 422]);
    const rows = await prisma.project.findMany({
      where: { id: { in: [BigInt(a.id), BigInt(b.id)] } },
      select: { id: true, parentId: true },
    });
    const parents = rows.filter((r) => r.parentId !== null);
    expect(parents).toHaveLength(1);
  });

  test("the audit preimage of a PATCH is read under the row lock, so concurrent patches chain", async () => {
    const { asGabriel } = await people();
    const x = await createProject(asGabriel, { title: "Original" });
    const id = BigInt(x.id);

    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM projects WHERE id = ${id} FOR UPDATE`;
        markLocked();
        await released;
        await tx.project.update({
          where: { id },
          data: { title: "Renamed by holder" },
        });
      },
      { timeout: 20_000 },
    );
    await locked;
    const patch = patchProject(asGabriel, x.id, { title: "Renamed by patch" });
    await waitForLockWaiters(1);
    release();
    await holder;
    expect((await patch).status).toBe(200);

    const rows = await prisma.activity.findMany({
      where: { action: "project.updated", entityId: id },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.before).toEqual({ title: "Renamed by holder" });
    expect(rows[0]?.after).toEqual({ title: "Renamed by patch" });
  });

  test("an id past the signed-bigint ceiling is a 404, not a 500 or a 422", async () => {
    const { asGabriel } = await people();
    expect((await getProject(asGabriel, "9223372036854775808")).status).toBe(
      404,
    );
    expect(
      (
        await json(
          BASE,
          "POST",
          { title: "x", parentId: "9223372036854775808" },
          asGabriel,
        )
      ).status,
    ).toBe(404);
  });

  // REGRESSION: `ID_PATTERN` used to bound the SHAPE at 19 digits (the signed-bigint ceiling's own
  // width), so a 20-digit id failed the route's schema before `parseId` ever ran, and came back as
  // a 422 instead of the 404 every other out-of-range id gets. An id out of range is out of range
  // regardless of how many digits it took to say so; see the class fix in `src/shared/ids.ts`.
  test("an id with MORE digits than the signed-bigint ceiling is a 404, not a 422", async () => {
    const { asGabriel } = await people();
    const overflow = "99999999999999999999"; // 20 digits, one more than the old pattern admitted
    expect((await getProject(asGabriel, overflow)).status).toBe(404);
    expect(
      (await json(BASE, "POST", { title: "x", parentId: overflow }, asGabriel))
        .status,
    ).toBe(404);
  });

  test("an Idempotency-Key replay is reauthorized for the credential asking now, not the one that recorded it", async () => {
    const { asGabriel, asAdmin } = await people();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });

    const mint = (scopes: string[]) => mintKey(asAdmin, scopes);
    // NOTE: two keys of the SAME agent (the admin's default one), so the ledger's
    // `principalUserId` is identical and the replay is decided on `key` + request hash alone. The
    // first holds `admin`, the narrower one does not.
    const full = await mint(["read", "write", "admin"]);
    const narrow = await mint(["read", "write"]);

    const key = "replay-scope-1";
    const body = { title: "Renamed by the admin key" };
    const first = await patchProject(
      { ...full, "Idempotency-Key": key },
      secret.id,
      body,
    );
    expect(first.status).toBe(200);
    expect(((await first.json()) as ProjectDetail).isPrivate).toBe(true);

    const replay = await patchProject(
      { ...narrow, "Idempotency-Key": key },
      secret.id,
      body,
    );
    // NOTE: the narrow key never held `admin`, so it must never see the private detail the admin
    // key's write recorded, cache or no cache.
    expect(replay.status).toBe(404);
    expect(replay.headers.get("idempotent-replayed")).not.toBe("true");
  });

  test("a sortOrder pushed to the 32-bit ceiling is reindexed instead of overflowing the next root", async () => {
    const { asGabriel, asLucas } = await people();
    const pushed = await createProject(asGabriel, {
      title: "Pushed",
      isPrivate: true,
    });
    expect(
      (await patchProject(asGabriel, pushed.id, { sortOrder: 2147483647 }))
        .status,
    ).toBe(200);

    const next = await createProject(asLucas, { title: "Next root" });
    expect(next.sortOrder).toBe(2048);

    const tree = await readTree(asGabriel);
    expect(node(tree, pushed.id)?.sortOrder).toBe(1024);
  });

  test("a merge target's child at the 32-bit ceiling is reindexed instead of overflowing the moved child", async () => {
    const { asGabriel } = await people();
    const target = await createProject(asGabriel, { title: "Target" });
    const pushedChild = await createProject(asGabriel, {
      title: "Pushed child",
      parentId: target.id,
    });
    expect(
      (
        await patchProject(asGabriel, pushedChild.id, {
          sortOrder: 2147483647,
        })
      ).status,
    ).toBe(200);
    const source = await createProject(asGabriel, { title: "Source" });
    const child = await createProject(asGabriel, {
      title: "Child",
      parentId: source.id,
    });

    expect((await mergeProject(asGabriel, source.id, target.id)).status).toBe(
      200,
    );

    const tree = await readTree(asGabriel);
    expect(node(tree, child.id)?.parentId).toBe(target.id);
    expect(node(tree, child.id)?.sortOrder).toBe(2048);
    expect(node(tree, pushedChild.id)?.sortOrder).toBe(1024);
  });

  test("a create's overflow reindex signals a PUBLIC sibling to a reader who cannot see the private project that triggered it", async () => {
    // NOTE: a single PATCH pushes a root's sortOrder straight to the ceiling; nothing here needs
    // millions of siblings to trigger the reindex on the very next create under the same parent.
    const { asGabriel, asLucas } = await people();
    const pub = await createProject(asGabriel, { title: "Público" });
    expect(
      (await patchProject(asGabriel, pub.id, { sortOrder: 2147483647 })).status,
    ).toBe(200);

    const secret = await createProject(asGabriel, {
      title: "Secreto",
      isPrivate: true,
    });
    expect(secret.sortOrder).toBe(2048);

    const tree = await readTree(asLucas);
    expect(node(tree, pub.id)?.sortOrder).toBe(1024);

    await ageChanges();
    const feed = (await changesFor(asLucas)).filter(
      (ch) => ch.entityType === "PROJECT" && ch.action === "project.moved",
    );
    // NOTE: Lucas never sees `secret` itself (not a member), but the reindexed PUBLIC sibling's
    // own activity reaches him: this is the fix.
    expect(feed.some((ch) => ch.entityId === secret.id)).toBe(false);
    const pubMoved = feed.find((ch) => ch.entityId === pub.id);
    expect(pubMoved?.before).toEqual({ sortOrder: 2147483647 });
    expect(pubMoved?.after).toEqual({ sortOrder: 1024 });
    expect(pubMoved?.meta).toEqual({ reindexedBy: secret.id });
  });

  test("a merge's overflow reindex signals a PUBLIC child of the target to a reader who cannot see the merge", async () => {
    const { asGabriel, asLucas } = await people();
    const target = await createProject(asGabriel, { title: "Target" });
    const pub = await createProject(asGabriel, {
      title: "Público",
      parentId: target.id,
    });
    expect(
      (await patchProject(asGabriel, pub.id, { sortOrder: 2147483647 })).status,
    ).toBe(200);

    const source = await createProject(asGabriel, {
      title: "Secreto",
      isPrivate: true,
    });
    const child = await createProject(asGabriel, {
      title: "Child",
      parentId: source.id,
      isPrivate: true,
    });
    expect((await mergeProject(asGabriel, source.id, target.id)).status).toBe(
      200,
    );

    const tree = await readTree(asLucas);
    expect(node(tree, pub.id)?.sortOrder).toBe(1024);

    await ageChanges();
    const feed = (await changesFor(asLucas)).filter(
      (ch) => ch.entityType === "PROJECT" && ch.action === "project.moved",
    );
    expect(feed.some((ch) => ch.entityId === source.id)).toBe(false);
    expect(feed.some((ch) => ch.entityId === child.id)).toBe(false);
    const pubMoved = feed.find((ch) => ch.entityId === pub.id);
    expect(pubMoved?.before).toEqual({ sortOrder: 2147483647 });
    expect(pubMoved?.after).toEqual({ sortOrder: 1024 });
    expect(pubMoved?.meta).toEqual({ reindexedBy: target.id });
  });

  test("moving a sibling to the end emits a project.moved even when its own sortOrder is unchanged", async () => {
    const { asGabriel } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B" });
    const c = await createProject(asGabriel, { title: "C" });
    expect([a.sortOrder, b.sortOrder, c.sortOrder]).toEqual([1024, 2048, 3072]);

    expect((await deleteProject(asGabriel, a.id)).status).toBe(200);
    // NOTE: B's own slot (2048) is exactly where it already sat; only C, reindexed underneath it,
    // moves. Nothing here changes B's `parentId` or `sortOrder`.
    const moved = await moveProject(asGabriel, b.id, {
      parentId: null,
      beforeId: null,
    });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as ProjectDetail).sortOrder).toBe(2048);

    const tree = await readTree(asGabriel);
    expect(node(tree, c.id)?.sortOrder).toBe(1024);
    expect(node(tree, b.id)?.sortOrder).toBe(2048);

    await ageChanges();
    const feed = (await changesFor(asGabriel)).filter(
      (ch) => ch.entityType === "PROJECT" && ch.action === "project.moved",
    );
    expect(feed.some((ch) => ch.entityId === b.id)).toBe(true);
    // NOTE: C is the one actually reindexed (1024 was A's slot before it was deleted); it gets its
    // OWN activity now too, not just a boolean folded into B's, since a reader who cannot see B
    // still needs a signal that C's own sortOrder changed.
    const cMoved = feed.find((ch) => ch.entityId === c.id);
    expect(cMoved?.before).toEqual({ sortOrder: 3072 });
    expect(cMoved?.after).toEqual({ sortOrder: 1024 });
    expect(cMoved?.meta).toEqual({ reindexedBy: b.id });
  });

  test("a private project's reindex of a PUBLIC sibling reaches a reader who cannot see the mover", async () => {
    const { asGabriel, asLucas } = await people();
    const pub1 = await createProject(asGabriel, { title: "Público 1" });
    const pub2 = await createProject(asGabriel, { title: "Público 2" });
    const secret = await createProject(asGabriel, {
      title: "Secreto",
      isPrivate: true,
    });

    // NOTE: moving the PRIVATE project to the front of the root siblings reindexes pub1 and pub2
    // underneath it. Lucas can never see `secret` (not a member), but he CAN see both public
    // siblings, and `/tree` already shows him their new order.
    const moved = await moveProject(asGabriel, secret.id, {
      parentId: null,
      beforeId: pub1.id,
    });
    expect(moved.status).toBe(200);

    const tree = await readTree(asLucas);
    const roots = tree
      .filter((n) => n.parentId === null && n.kind === "STANDARD")
      .map((n) => n.id);
    expect(roots.indexOf(pub1.id)).toBeLessThan(roots.indexOf(pub2.id));

    await ageChanges();
    const feed = (await changesFor(asLucas)).filter(
      (ch) => ch.entityType === "PROJECT" && ch.action === "project.moved",
    );
    // NOTE: nothing about `secret` itself ever reaches Lucas's feed, but the reindexed PUBLIC
    // siblings' own activities do: this is the fix. `reindexedBy` names `secret`'s id (bare ids are
    // not sensitive; only titles and other content are), so Lucas sees ids move without a title.
    expect(feed.some((ch) => ch.entityId === secret.id)).toBe(false);
    expect(feed.some((ch) => ch.entityId === pub1.id)).toBe(true);
    expect(feed.some((ch) => ch.entityId === pub2.id)).toBe(true);
  });

  test("the merge's children preimage is read under a row lock, so a concurrent PATCH chains before it", async () => {
    const { asGabriel } = await people();
    const source = await createProject(asGabriel, { title: "Source" });
    const target = await createProject(asGabriel, { title: "Target" });
    const child = await createProject(asGabriel, {
      title: "Child",
      parentId: source.id,
    });
    const childId = BigInt(child.id);

    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM projects WHERE id = ${childId} FOR UPDATE`;
        markLocked();
        await released;
        await tx.project.update({
          where: { id: childId },
          data: { sortOrder: 9999 },
        });
      },
      { timeout: 20_000 },
    );
    await locked;
    const merge = mergeProject(asGabriel, source.id, target.id);
    await waitForLockWaiters(1);
    release();
    await holder;
    expect((await merge).status).toBe(200);

    await ageChanges();
    const feed = (await changesFor(asGabriel)).filter(
      (ch) =>
        ch.entityType === "PROJECT" &&
        ch.entityId === child.id &&
        ch.action === "project.moved",
    );
    expect(feed).toHaveLength(1);
    expect(feed[0]?.before).toEqual({
      parentId: source.id,
      sortOrder: 9999,
    });
  });

  test("the service's own visibility checks refuse an invisible parent or merge target, independent of the controller's reauthorization", async () => {
    // NOTE: called on the SERVICE directly, bypassing the controller's `requireVisibleNow`, which
    // otherwise reauthorizes the same ids and would make a removed check here invisible to a test
    // that only ever goes through HTTP (see the note on `isProjectVisible`).
    const {
      createProject: createProjectDirect,
      mergeProject: mergeProjectDirect,
      ProjectNotFoundError,
    } = await import("@/api/features/tasks/projects/projects.service");
    const { asGabriel, asLucas, gabriel } = await people();
    const secret = await createProject(asLucas, {
      title: "Secret",
      isPrivate: true,
    });
    const mine = await createProject(asGabriel, { title: "Mine" });
    const gabrielViewer = {
      userId: gabriel.id,
      visibleAs: gabriel.id,
      isAdmin: false,
      orgId: 1n,
    };

    await expect(
      createProjectDirect(
        { title: "Child of secret", parentId: BigInt(secret.id) },
        { viewer: gabrielViewer, via: "WEB" },
      ),
    ).rejects.toThrow(ProjectNotFoundError);

    await expect(
      mergeProjectDirect(BigInt(mine.id), BigInt(secret.id), {
        viewer: gabrielViewer,
        via: "WEB",
      }),
    ).rejects.toThrow(ProjectNotFoundError);
  });

  test("updateProject writes member changes in ONE createMany call, never recordActivity per member", async () => {
    // NOTE: called on the SERVICE directly, over a real transaction whose `tx.activity` is
    // wrapped to record how it was invoked: the rows a loop of `recordActivity` produces are
    // identical to a `recordActivities` batch, so only the call SHAPE tells a regression apart
    // from the fix (see the note on `recordActivities` in docs/api.md).
    const { updateProject: updateProjectDirect } = await import(
      "@/api/features/tasks/projects/projects.service"
    );
    const { gabriel, lucas, admin, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Team" });
    const gabrielViewer = {
      userId: gabriel.id,
      visibleAs: gabriel.id,
      isAdmin: false,
      orgId: 1n,
    };

    const calls: Array<{ method: string; rows: number }> = [];
    await prisma.$transaction(async (tx) => {
      const spiedActivity = new Proxy(tx.activity, {
        get(target, prop) {
          const fn = Reflect.get(target, prop);
          if (prop === "create") {
            return async (...args: unknown[]) => {
              calls.push({ method: "create", rows: 1 });
              // biome-ignore lint/suspicious/noExplicitAny: spying on the real Prisma delegate.
              return (fn as any).apply(target, args);
            };
          }
          if (prop === "createMany") {
            return async (...args: unknown[]) => {
              const data = (args[0] as { data: unknown[] }).data;
              calls.push({ method: "createMany", rows: data.length });
              // biome-ignore lint/suspicious/noExplicitAny: spying on the real Prisma delegate.
              return (fn as any).apply(target, args);
            };
          }
          return fn;
        },
      });
      const spiedTx = new Proxy(tx, {
        get(target, prop) {
          if (prop === "activity") return spiedActivity;
          return Reflect.get(target, prop);
        },
      });

      await updateProjectDirect(
        BigInt(project.id),
        { addMemberIds: [lucas.id, admin.id] },
        { viewer: gabrielViewer, via: "WEB" },
        spiedTx as never,
      );
    });

    // NOTE: two members added; a `recordActivity` loop would show up here as two `create` calls
    // and no `createMany` at all, which is exactly the regression this pins.
    expect(calls).toEqual([{ method: "createMany", rows: 2 }]);
  });

  test("an Idempotency-Key replay recomputes ancestors for the credential asking now, even when the mutated project itself stays visible", async () => {
    const { asGabriel, asAdmin, admin } = await people();
    const privateParent = await createProject(asGabriel, {
      title: "Privado",
      isPrivate: true,
    });
    // NOTE: restricted to its own people, the admin among them, so the admin's narrow key sees the
    // child and not its parent (fazer-ai/projects#204: an inheriting child would be hidden with it).
    const publicChild = await createProject(asGabriel, {
      title: "Público",
      parentId: privateParent.id,
      isPrivate: true,
      memberIds: [admin.id.toString()],
    });

    const mint = (scopes: string[]) => mintKey(asAdmin, scopes);
    const full = await mint(["read", "write", "admin"]);
    const narrow = await mint(["read", "write"]);

    const key = "replay-ancestor-1";
    const body = { title: "Renamed by the admin key" };
    const first = await patchProject(
      { ...full, "Idempotency-Key": key },
      publicChild.id,
      body,
    );
    expect(first.status).toBe(200);
    expect(((await first.json()) as ProjectDetail).path).toEqual([
      {
        id: privateParent.id,
        title: "Privado",
        color: null,
        icon: { kind: "color" },
      },
    ]);

    // NOTE: the admin is a member of the child, so the narrow key's `prepare` check on it alone passes; only the
    // reauthorized `path` (recomputed for THIS credential, never trusted from the cache) can catch
    // that it must not see the private parent's title.
    const replay = await patchProject(
      { ...narrow, "Idempotency-Key": key },
      publicChild.id,
      body,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(((await replay.json()) as ProjectDetail).path).toEqual([]);
  });

  test("a DELETE's own Idempotency-Key replay still succeeds after the row is soft-deleted", async () => {
    const { asGabriel } = await people();
    const x = await createProject(asGabriel, { title: "X" });
    const headers = { ...asGabriel, "Idempotency-Key": "delete-replay-1" };

    const first = await deleteProject(headers, x.id);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ success: true });

    const replay = await deleteProject(headers, x.id);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual({ success: true });
  });

  test("an id past the signed-bigint ceiling is a 404, not a 500, on every mutating route", async () => {
    const { asGabriel } = await people();
    const overflow = "9223372036854775808";
    const other = await createProject(asGabriel, { title: "Other" });

    expect(
      (await patchProject(asGabriel, overflow, { title: "x" })).status,
    ).toBe(404);
    expect(
      (await moveProject(asGabriel, overflow, { parentId: null })).status,
    ).toBe(404);
    expect((await mergeProject(asGabriel, overflow, other.id)).status).toBe(
      404,
    );
    expect((await archiveProject(asGabriel, overflow)).status).toBe(404);
    expect((await unarchiveProject(asGabriel, overflow)).status).toBe(404);
    expect((await deleteProject(asGabriel, overflow)).status).toBe(404);
  });

  test("a cycle beyond the ancestor-walk depth guard is refused, not silently committed", async () => {
    const { asGabriel, gabriel } = await people();
    // NOTE: MAX_TREE_DEPTH (1000) ancestors above the deepest node, built directly in the
    // database in one statement (`createProjectChain`).
    const chain = await createProjectChain(gabriel.id, 1002, "L");
    const rootId = chain[0] as bigint;
    const deepestId = chain[chain.length - 1] as bigint;

    const res = await moveProject(asGabriel, rootId.toString(), {
      parentId: deepestId.toString(),
    });
    expect(res.status).toBe(422);

    const row = await prisma.project.findUnique({
      where: { id: rootId },
      select: { parentId: true },
    });
    expect(row?.parentId).toBeNull();
  });

  // REGRESSION (verificador finding on PR #17): `moveProject`'s cycle check only walks the
  // DESTINATION's ancestors to confirm the moved project is not among them; it never looked at
  // how deep the moved SUBTREE's own descendants reach. Moving the root of a 600-level subtree
  // under the deepest node of another 600-level subtree passes that check (no cycle) and commits,
  // leaving some descendants past MAX_TREE_DEPTH (1000) from the true root. Reading (or even just
  // building the response for an unrelated write on) one of those descendants then called the
  // THROWING `ancestorChain` for its breadcrumb, so a valid, visible project answered 500 on GET,
  // and a PATCH that touched nothing about the tree rolled back entirely because it builds its own
  // response inside the same transaction. Fixed by giving the breadcrumb its own non-throwing walk
  // (`ancestorChainForPath`), separate from the cycle check's.
  test("a project past the depth guard, reached only through an ordinary deep move, still reads and patches", async () => {
    const { asGabriel, gabriel } = await people();

    async function buildChain(depth: number): Promise<{
      rootId: bigint;
      deepestId: bigint;
    }> {
      const chain = await createProjectChain(
        gabriel.id,
        depth,
        `chain-${depth}-`,
      );
      return {
        rootId: chain[0] as bigint,
        deepestId: chain[chain.length - 1] as bigint,
      };
    }

    // NOTE: 600 + 600 = 1200, past MAX_TREE_DEPTH (1000), but NEITHER side alone is anywhere close
    // to it, so the destination's own ancestor walk (600) never trips the cycle check's guard.
    const destination = await buildChain(600);
    const moved = await buildChain(600);

    const move = await moveProject(asGabriel, moved.rootId.toString(), {
      parentId: destination.deepestId.toString(),
    });
    expect(move.status).toBe(200);

    // NOTE: the moved subtree's OWN deepest node is now ~1200 levels from the true root: past the
    // guard, but a completely ordinary, visible, non-corrupted project.
    const read = await getProject(asGabriel, moved.deepestId.toString());
    expect(read.status).toBe(200);
    const body = (await read.json()) as ProjectDetail;
    expect(body.id).toBe(moved.deepestId.toString());

    // NOTE: a patch that never touches the tree shape must not roll back over how deep its OWN
    // response's breadcrumb would have to walk to render.
    const patch = await patchProject(asGabriel, moved.deepestId.toString(), {
      title: "renamed past the guard",
    });
    expect(patch.status).toBe(200);
    const patched = (await patch.json()) as ProjectDetail;
    expect(patched.title).toBe("renamed past the guard");

    const stored = await prisma.project.findUnique({
      where: { id: moved.deepestId },
      select: { title: true },
    });
    expect(stored?.title).toBe("renamed past the guard");
  });

  // NOTE: A shallow, ACTUAL cycle (never producible through the API: every structural write
  // checks for exactly this) has to be built by writing `parentId` directly, the same corrupted-
  // row shape `MAX_TREE_DEPTH` itself exists to survive. A read must tell this apart from the
  // "just deep, not a cycle" case the previous test covers: a repeated id is refused immediately,
  // regardless of how few levels it took to close the loop, never rendered as a breadcrumb that
  // would otherwise walk the same handful of projects forever.
  test("a genuine cycle (only reachable by writing parentId directly) is refused on read, not walked forever", async () => {
    const { asGabriel, gabriel } = await people();
    const a = await prisma.project.create({
      data: {
        orgId: 1n,
        workflowId: await defaultWorkflowId(1n, prisma),
        kind: "STANDARD",
        ownerId: gabriel.id,
        title: "A",
        sortOrder: 1024,
      },
      select: { id: true },
    });
    const b = await prisma.project.create({
      data: {
        orgId: 1n,
        workflowId: await defaultWorkflowId(1n, prisma),
        kind: "STANDARD",
        ownerId: gabriel.id,
        parentId: a.id,
        title: "B",
        sortOrder: 1024,
      },
      select: { id: true },
    });
    // NOTE: closes the loop: A's parent becomes B, and B's parent is already A. Since #204 the access
    // trigger refuses that write (its walk up finds no root), so the corrupted row is written with
    // the triggers off, the way a restore or a hand edit outside the app would leave it.
    const refused = await prisma.project
      .update({ where: { id: a.id }, data: { parentId: b.id } })
      .then(
        () => "written",
        (error: Error) => error.message,
      );
    expect(refused).toContain("no root above project");
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.project.update({
        where: { id: a.id },
        data: { parentId: b.id },
      });
    });

    const read = await getProject(asGabriel, b.id.toString());
    expect(read.status).toBe(422);
  });

  test("a sibling lock wait orders by the winning transaction's new sortOrder, not the value from before the wait", async () => {
    const { asGabriel } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B" });
    const c = await createProject(asGabriel, { title: "C" });
    const d = await createProject(asGabriel, { title: "D" });
    const aId = BigInt(a.id);

    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM projects WHERE id = ${aId} FOR UPDATE`;
        markLocked();
        await released;
        // NOTE: A moves from 1024 (first) to 2500 (between B's 2048 and C's 3072) while the move
        // below is already waiting on A's lock.
        await tx.project.update({
          where: { id: aId },
          data: { sortOrder: 2500 },
        });
      },
      { timeout: 20_000 },
    );
    await locked;
    // NOTE: moving D to the end reindexes every OTHER root sibling (A, B, C), which locks A among
    // them and has to wait for the holder above.
    const move = moveProject(asGabriel, d.id, {
      parentId: null,
      beforeId: null,
    });
    await waitForLockWaiters(1);
    release();
    await holder;
    expect((await move).status).toBe(200);

    const tree = await readTree(asGabriel);
    const roots = tree.filter(
      (n) => n.parentId === null && n.kind === "STANDARD",
    );
    // NOTE: sorted by the CURRENT sortOrder (B 2048, A 2500, C 3072), not the value read before the
    // lock wait (A 1024, which would have put A first).
    expect(roots.map((n) => n.id)).toEqual([b.id, a.id, c.id, d.id]);
  });

  test("reindexing a tied pair of siblings keeps the DATABASE's own title order, not JavaScript's", async () => {
    // NOTE: PostgreSQL's collation and JavaScript's default `String.prototype.localeCompare` can
    // disagree on two titles like these: on the glibc `en_US.UTF-8` collation this project's CI
    // has run on, Postgres orders "Zebra" before "apple", while `localeCompare` puts "apple"
    // first. Which one wins depends on the DATABASE's own collation (glibc vs. ICU vs. the
    // platform's own libc), which differs across machines and Postgres builds, so this test does
    // not hard-code either order: it asks the database directly for the order it would give these
    // two titles, then asserts the reindex agrees with THAT, whichever way it comes out. `GET
    // /tree` orders through Prisma, which is the database's own collation, so a reindex has to
    // agree with it or it silently reverses two titles a listing already showed in agreement.
    const { asGabriel } = await people();
    // NOTE: created in the OPPOSITE order from the expected result on this test's own titles (see
    // below), so a tie-break that silently fell back to id order (rather than genuinely reading
    // the database's title collation) would also be caught here, not just a JavaScript
    // `localeCompare` mistake.
    const apple = await createProject(asGabriel, { title: "apple" });
    const zebra = await createProject(asGabriel, { title: "Zebra" });

    // NOTE: the database's own answer for how these two titles collate, read directly rather than
    // assumed: whatever it says is what a correct reindex (and this assertion) must agree with.
    const collated = await prisma.$queryRaw<
      Array<{ title: string }>
    >`SELECT title FROM (VALUES ('apple'), ('Zebra')) AS t(title) ORDER BY title ASC LIMIT 1`;
    // NOTE: the two titles must actually collate as unequal (they always have, on every
    // collation this suite has run under), or this test would pass vacuously no matter what the
    // reindex does.
    if (
      collated[0] === undefined ||
      !["apple", "Zebra"].includes(collated[0].title)
    ) {
      throw new Error(
        `expected the database to order "apple" and "Zebra" unambiguously, got ${JSON.stringify(collated)}`,
      );
    }
    const firstTitle = collated[0].title;
    const secondTitle = firstTitle === "apple" ? "Zebra" : "apple";

    // NOTE: a tie in sortOrder is what pushes the ordering decision down to the title tie-break.
    expect(
      (await patchProject(asGabriel, apple.id, { sortOrder: 1024 })).status,
    ).toBe(200);
    expect(
      (await patchProject(asGabriel, zebra.id, { sortOrder: 1024 })).status,
    ).toBe(200);

    const rootTitles = (tree: ProjectNode[]) =>
      tree
        .filter((n) => n.parentId === null && n.kind === "STANDARD")
        .map((n) => n.title);

    const before = rootTitles(await readTree(asGabriel));
    expect(before.indexOf(firstTitle)).toBeLessThan(
      before.indexOf(secondTitle),
    );

    // NOTE: moving an unrelated project into the same parent reindexes every root sibling,
    // including the tied pair, even though neither one's own position was ever asked to change.
    const other = await createProject(asGabriel, { title: "Other" });
    expect(
      (
        await moveProject(asGabriel, other.id, {
          parentId: null,
          beforeId: null,
        })
      ).status,
    ).toBe(200);

    const after = rootTitles(await readTree(asGabriel));
    expect(after.indexOf(firstTitle)).toBeLessThan(after.indexOf(secondTitle));
  });

  test("merging a project that already redirects to it retargets incoming redirects to the new destination", async () => {
    const { asGabriel } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B" });
    const c = await createProject(asGabriel, { title: "C" });

    expect((await mergeProject(asGabriel, a.id, b.id)).status).toBe(200);
    expect((await detail(asGabriel, a.id)).mergedIntoId).toBe(b.id);

    expect((await mergeProject(asGabriel, b.id, c.id)).status).toBe(200);
    // NOTE: A must now point straight at C, not still at B (which is itself now a redirect): a
    // client following A's `mergedIntoId` must reach a live project in one hop.
    expect((await detail(asGabriel, a.id)).mergedIntoId).toBe(c.id);
    expect((await detail(asGabriel, b.id)).mergedIntoId).toBe(c.id);

    // NOTE: B is empty (its own merge moved nothing into it) and archived, so it can be deleted;
    // that must not break A's redirect, which no longer routes through B at all.
    expect((await deleteProject(asGabriel, b.id)).status).toBe(200);
    expect((await detail(asGabriel, a.id)).mergedIntoId).toBe(c.id);

    await ageChanges();
    const feed = (await changesFor(asGabriel)).filter(
      (ch) => ch.entityId === a.id && ch.action === "project.merged",
    );
    const retargeted = feed.find(
      (ch) => (ch.after as { mergedIntoId?: string })?.mergedIntoId === c.id,
    );
    expect(retargeted?.before).toEqual({ mergedIntoId: b.id });
    expect(retargeted?.meta).toEqual({ retargetedFrom: b.id });
  });

  test("subtreeOpenCount adds the open tasks of every sub-project the reader received, and openCount stays the project's own (#227)", async () => {
    const { asGabriel, asLucas } = await people();
    const canceled = await statusNamed(asGabriel, "Cancelado");
    const parent = await createProject(asGabriel, { title: "Pai" });
    const child = await createProject(asGabriel, {
      title: "Filho",
      parentId: parent.id,
    });
    const grandchild = await createProject(asGabriel, {
      title: "Neto",
      parentId: child.id,
    });
    // NOTE: restricted to Gabriel, so Lucas sees the parent and never this one.
    const secret = await createProject(asGabriel, {
      title: "Restrito",
      parentId: parent.id,
      isPrivate: true,
    });
    const archived = await createProject(asGabriel, {
      title: "Arquivado",
      parentId: parent.id,
    });
    const leaf = await createProject(asGabriel, { title: "Folha" });

    const add = async (projectId: string, n: number) => {
      const made = [];
      for (let i = 0; i < n; i++) {
        made.push(await createTask(asGabriel, { title: `t${i}`, projectId }));
      }
      return made;
    };
    const [done, dropped, trashed] = await add(child.id, 5);
    await okJson(await completeTask(asGabriel, (done as { id: string }).id));
    await okJson(
      await patchTask(asGabriel, (dropped as { id: string }).id, {
        statusId: canceled.id,
      }),
    );
    expect(
      (await deleteTask(asGabriel, (trashed as { id: string }).id)).status,
    ).toBe(200);
    await add(grandchild.id, 1);
    await add(secret.id, 3);
    await add(archived.id, 4);
    await add(leaf.id, 1);
    expect((await archiveProject(asGabriel, archived.id)).status).toBe(200);

    // NOTE: child 2 open (done, cancelled and trashed left out) + grandchild 1 + restricted 3; the
    // archived child is not in this answer, so it does not add to it either.
    const plain = await readTree(asGabriel);
    expect(node(plain, parent.id)?.openCount).toBe(0);
    expect(node(plain, parent.id)?.subtreeOpenCount).toBe(6);
    expect(node(plain, child.id)?.openCount).toBe(2);
    expect(node(plain, child.id)?.subtreeOpenCount).toBe(3);
    expect(node(plain, grandchild.id)?.subtreeOpenCount).toBe(1);
    expect(node(plain, leaf.id)?.subtreeOpenCount).toBe(1);

    // NOTE: shown, the archived child is a child like any other, so its 4 count.
    const withArchived = await readTree(asGabriel, "?includeArchived=true");
    expect(node(withArchived, parent.id)?.subtreeOpenCount).toBe(10);
    expect(node(withArchived, archived.id)?.subtreeOpenCount).toBe(4);

    // NOTE: Lucas does not receive the restricted child, so its 3 never reach his parent.
    const lucasTree = await readTree(asLucas);
    expect(node(lucasTree, secret.id)).toBeUndefined();
    expect(node(lucasTree, parent.id)?.subtreeOpenCount).toBe(3);

    // NOTE: a sub-project moved out takes its tasks with it.
    expect(
      (await moveProject(asGabriel, child.id, { parentId: null })).status,
    ).toBe(200);
    const moved = await readTree(asGabriel);
    expect(node(moved, parent.id)?.subtreeOpenCount).toBe(3);
    expect(node(moved, child.id)?.subtreeOpenCount).toBe(3);
  });
});
