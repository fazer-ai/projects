import { expect, test } from "bun:test";
import { defaultWorkflowId } from "@/api/features/tasks/statuses/statuses.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { createProjectChain, createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#204. A child project inherits who may see it from its parent, plus its
// own people; a private child is restricted to its own people. Every read is checked through the
// real app: the tree, the detail, the task search and the changes feed.

const BASE = "/api/v1/projects";

type Headers = Record<string, string>;

interface ProjectNode {
  id: string;
  title: string;
  parentId: string | null;
  isPrivate: boolean;
  access: "PUBLIC" | "PRIVATE" | "INHERIT" | "RESTRICTED";
  visibility: "public" | "members";
  memberIds: string[];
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
  return {
    gabriel,
    lucas,
    nina,
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(await sessionCookieFor(lucas)),
    asNina: withCookie(await sessionCookieFor(nina)),
    asAdmin: withCookie(await sessionCookieFor(admin)),
  };
}

const createProject = async (
  headers: Headers,
  body: Record<string, unknown>,
): Promise<ProjectNode> =>
  okJson<ProjectNode>(await json(BASE, "POST", body, headers), 201);

const patchProject = async (
  headers: Headers,
  id: string,
  body: Record<string, unknown>,
) => okJson<ProjectNode>(await json(`${BASE}/${id}`, "PATCH", body, headers));

async function treeIds(headers: Headers): Promise<string[]> {
  const res = await api(`${BASE}/tree`, { headers });
  const tree = await okJson<{ data: ProjectNode[] }>(res);
  return tree.data.map((node) => node.id);
}

async function status(headers: Headers, id: string): Promise<number> {
  return (await api(`${BASE}/${id}`, { headers })).status;
}

async function searchedTaskIds(headers: Headers): Promise<string[]> {
  const res = await json("/api/v1/tasks/search", "POST", {}, headers);
  const body = await okJson<{ data: Array<{ id: string }> }>(res);
  return body.data.map((task) => task.id);
}

async function changedProjectIds(headers: Headers): Promise<string[]> {
  await ageChanges();
  const res = await api("/api/v1/changes?since=0&limit=500", { headers });
  const body = await okJson<{
    data: Array<{ entityType: string; entityId: string }>;
  }>(res);
  return body.data
    .filter((change) => change.entityType === "PROJECT")
    .map((change) => change.entityId);
}

describeIntegration("project access inheritance (#204)", () => {
  test("a private root hides its whole inheriting branch from a non-member, in every read", async () => {
    const { asGabriel, asLucas, asAdmin } = await people();
    const a = await createProject(asGabriel, { title: "A", isPrivate: true });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });
    const c = await createProject(asGabriel, { title: "C", parentId: b.id });
    const task = await createTask(asGabriel, { title: "t", projectId: c.id });

    expect([a.access, b.access, c.access]).toEqual([
      "PRIVATE",
      "INHERIT",
      "INHERIT",
    ]);
    expect([a.visibility, b.visibility, c.visibility]).toEqual([
      "members",
      "members",
      "members",
    ]);

    const lucasTree = await treeIds(asLucas);
    for (const p of [a, b, c]) {
      expect(lucasTree).not.toContain(p.id);
      expect(await status(asLucas, p.id)).toBe(404);
    }
    expect(await searchedTaskIds(asLucas)).not.toContain(task.id);
    const lucasChanges = await changedProjectIds(asLucas);
    for (const p of [a, b, c]) expect(lucasChanges).not.toContain(p.id);

    for (const headers of [asGabriel, asAdmin]) {
      const tree = await treeIds(headers);
      for (const p of [a, b, c]) expect(tree).toContain(p.id);
      expect(await searchedTaskIds(headers)).toContain(task.id);
    }
  });

  test("a member of the root sees every inheriting child, with no write on the children", async () => {
    const { asGabriel, asLucas, lucas } = await people();
    const a = await createProject(asGabriel, { title: "A", isPrivate: true });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });
    const c = await createProject(asGabriel, { title: "C", parentId: b.id });
    const childrenBefore = await prisma.project.findMany({
      where: { id: { in: [BigInt(b.id), BigInt(c.id)] } },
      select: { id: true, updatedAt: true, isPrivate: true },
      orderBy: { id: "asc" },
    });

    await patchProject(asGabriel, a.id, {
      addMemberIds: [lucas.id.toString()],
    });

    const tree = await treeIds(asLucas);
    for (const p of [a, b, c]) {
      expect(tree).toContain(p.id);
      expect(await status(asLucas, p.id)).toBe(200);
    }
    const childrenAfter = await prisma.project.findMany({
      where: { id: { in: [BigInt(b.id), BigInt(c.id)] } },
      select: { id: true, updatedAt: true, isPrivate: true },
      orderBy: { id: "asc" },
    });
    expect(childrenAfter).toEqual(childrenBefore);
  });

  test("a restricted grandchild of a public root is seen only by its own people and an admin", async () => {
    const { asGabriel, asLucas, asNina, asAdmin, lucas } = await people();
    const r = await createProject(asGabriel, { title: "R" });
    const s = await createProject(asGabriel, { title: "S", parentId: r.id });
    const t = await createProject(asGabriel, {
      title: "T",
      parentId: s.id,
      isPrivate: true,
      memberIds: [lucas.id.toString()],
    });

    expect([r.access, s.access, t.access]).toEqual([
      "PUBLIC",
      "INHERIT",
      "RESTRICTED",
    ]);
    expect([r.visibility, s.visibility, t.visibility]).toEqual([
      "public",
      "public",
      "members",
    ]);

    const ninaTree = await treeIds(asNina);
    expect(ninaTree).toContain(r.id);
    expect(ninaTree).toContain(s.id);
    expect(ninaTree).not.toContain(t.id);
    expect(await status(asNina, t.id)).toBe(404);
    for (const headers of [asGabriel, asLucas, asAdmin]) {
      expect(await status(headers, t.id)).toBe(200);
    }
  });

  test("a child created under a private project inherits it and is invisible to a non-member", async () => {
    const { asGabriel, asNina } = await people();
    const a = await createProject(asGabriel, { title: "A", isPrivate: true });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });
    expect(b.isPrivate).toBe(false);
    expect(b.access).toBe("INHERIT");
    expect(await status(asNina, b.id)).toBe(404);
  });

  test("moving an inheriting project from a public branch into a private one hides it, and back shows it", async () => {
    const { asGabriel, asNina } = await people();
    const open = await createProject(asGabriel, { title: "Open" });
    const closed = await createProject(asGabriel, {
      title: "Closed",
      isPrivate: true,
    });
    const p = await createProject(asGabriel, {
      title: "P",
      parentId: open.id,
    });
    const below = await createProject(asGabriel, {
      title: "Below",
      parentId: p.id,
    });
    expect(await status(asNina, p.id)).toBe(200);

    await okJson(
      await json(
        `${BASE}/${p.id}/move`,
        "POST",
        { parentId: closed.id },
        asGabriel,
      ),
    );
    expect(await status(asNina, p.id)).toBe(404);
    expect(await status(asNina, below.id)).toBe(404);

    await okJson(
      await json(
        `${BASE}/${p.id}/move`,
        "POST",
        { parentId: open.id },
        asGabriel,
      ),
    );
    expect(await status(asNina, p.id)).toBe(200);
    expect(await status(asNina, below.id)).toBe(200);
  });

  test("making the root private, then public again, closes and reopens the whole branch", async () => {
    const { asGabriel, asNina } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B", parentId: a.id });
    expect(await status(asNina, b.id)).toBe(200);

    await patchProject(asGabriel, a.id, { isPrivate: true });
    expect(await status(asNina, a.id)).toBe(404);
    expect(await status(asNina, b.id)).toBe(404);

    await patchProject(asGabriel, a.id, { isPrivate: false });
    expect(await status(asNina, b.id)).toBe(200);
  });

  test("a project written straight to the database under a private parent inherits it too", async () => {
    const { asGabriel, asNina, gabriel } = await people();
    const a = await createProject(asGabriel, { title: "A", isPrivate: true });
    const direct = await prisma.project.create({
      data: {
        orgId: 1n,
        workflowId: await defaultWorkflowId(1n, prisma),
        title: "Direct",
        parentId: BigInt(a.id),
        ownerId: gabriel.id,
      },
      select: { id: true },
    });
    expect(await status(asNina, direct.id.toString())).toBe(404);
    expect(await status(asGabriel, direct.id.toString())).toBe(200);
  });

  // NOTE: Codex r5 on #213. The count of what follows a privacy change comes from the server, so an
  // archived project in between (which the default tree leaves out) does not hide what is below it.
  test("the detail counts every inheriting sub-project, through an archived one and stopping at a restricted one", async () => {
    const { asGabriel } = await people();
    const p = await createProject(asGabriel, { title: "P" });
    const a = await createProject(asGabriel, { title: "A", parentId: p.id });
    await createProject(asGabriel, { title: "B", parentId: a.id });
    const r = await createProject(asGabriel, {
      title: "R",
      parentId: p.id,
      isPrivate: true,
    });
    await createProject(asGabriel, { title: "Below R", parentId: r.id });
    await prisma.project.update({
      where: { id: BigInt(a.id) },
      data: { archivedAt: new Date() },
    });
    const detail = await okJson<{ inheritingBelow: number }>(
      await api(`${BASE}/${p.id}`, { headers: asGabriel }),
    );
    expect(detail.inheritingBelow).toBe(2);
  });

  // NOTE: Codex r1 on #213. A move may stack a deep subtree under a deep branch, so a project can sit
  // more than the tree's 1000-level limit below its private ancestor; its chain must still reach it.
  test("a project more than 1000 levels below a private root is still hidden from a non-member", async () => {
    const { asNina, gabriel } = await people();
    const chain = await createProjectChain(gabriel.id, 1010, "D");
    await prisma.project.update({
      where: { id: chain[0] as bigint },
      data: { isPrivate: true },
    });
    const deepest = (chain.at(-1) as bigint).toString();
    expect(await status(asNina, deepest)).toBe(404);
    const reached = await prisma.projectAccessPath.findFirst({
      where: {
        projectId: chain.at(-1) as bigint,
        ancestorId: chain[0] as bigint,
      },
    });
    expect(reached?.depth).toBe(1009);
  }, 120_000);

  test("a project with no access chain is never public, in the read or in what it reports", async () => {
    const { asGabriel, asNina } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    expect(await status(asNina, a.id)).toBe(200);
    await prisma.projectAccessPath.deleteMany({
      where: { projectId: BigInt(a.id) },
    });
    expect(await status(asNina, a.id)).toBe(404);
    const own = await okJson<ProjectNode>(
      await api(`${BASE}/${a.id}`, { headers: asGabriel }),
    );
    expect(own.visibility).toBe("members");
  });

  // NOTE: a restricted child of a private project starts its own chain: the people of the parent do
  // not see it through the parent, only its own people do.
  test("a restricted child of a private project is hidden from the parent's members, and seen by its own", async () => {
    const { asGabriel, asLucas, asNina, lucas, nina } = await people();
    const a = await createProject(asGabriel, {
      title: "A",
      isPrivate: true,
      memberIds: [lucas.id.toString()],
    });
    const r = await createProject(asGabriel, {
      title: "R",
      parentId: a.id,
      isPrivate: true,
      memberIds: [nina.id.toString()],
    });
    const below = await createProject(asGabriel, {
      title: "Below",
      parentId: r.id,
    });
    expect(r.access).toBe("RESTRICTED");
    expect(await status(asLucas, a.id)).toBe(200);
    expect(await status(asLucas, r.id)).toBe(404);
    expect(await status(asLucas, below.id)).toBe(404);
    expect(await status(asNina, r.id)).toBe(200);
    expect(await status(asNina, below.id)).toBe(200);
    expect(await status(asNina, a.id)).toBe(404);
  });
});
