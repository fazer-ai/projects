import { expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#475. A project's detail lists the sub-projects right below it, for its page
// to show without reading the whole tree: only those this reader sees, archived ones marked, in the
// tree's order, each with its open task count.

const BASE = "/api/v1/projects";

type Headers = Record<string, string>;

interface Child {
  id: string;
  title: string;
  color: string | null;
  icon: { kind: string };
  archivedAt: string | null;
  openCount: number;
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
  return {
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(await sessionCookieFor(lucas)),
    lucas,
  };
}

const createProject = async (headers: Headers, body: Record<string, unknown>) =>
  okJson<{ id: string }>(await json(BASE, "POST", body, headers), 201);

const childrenOf = async (headers: Headers, id: string) =>
  (await okJson<{ children: Child[] }>(await api(`${BASE}/${id}`, { headers })))
    .children;

describeIntegration("a project's sub-projects on its detail", () => {
  test("the direct ones, in the tree's order, with their glyph and open tasks, archived ones marked", async () => {
    const { asGabriel } = await people();
    const parent = await createProject(asGabriel, { title: "Pai" });
    expect(await childrenOf(asGabriel, parent.id)).toEqual([]);
    const second = await createProject(asGabriel, {
      title: "B depois",
      parentId: parent.id,
      color: "#ff0000",
    });
    const first = await createProject(asGabriel, {
      title: "A antes",
      parentId: parent.id,
    });
    await createProject(asGabriel, { title: "Neto", parentId: second.id });
    await createTask(asGabriel, { title: "uma", projectId: second.id });
    await createTask(asGabriel, { title: "outra", projectId: second.id });
    const archivedAt = new Date("2026-10-01T12:00:00Z");
    await prisma.project.update({
      where: { id: BigInt(first.id) },
      data: { archivedAt },
    });

    expect(await childrenOf(asGabriel, parent.id)).toEqual([
      {
        id: second.id,
        title: "B depois",
        color: "#ff0000",
        icon: { kind: "color" },
        archivedAt: null,
        openCount: 2,
      },
      {
        id: first.id,
        title: "A antes",
        color: null,
        icon: { kind: "color" },
        archivedAt: archivedAt.toISOString(),
        openCount: 0,
      },
    ]);
  });

  test("a restricted sub-project is listed only to who sees it", async () => {
    const { asGabriel, asLucas, lucas } = await people();
    const parent = await createProject(asGabriel, { title: "Público" });
    const open = await createProject(asGabriel, {
      title: "Herda",
      parentId: parent.id,
    });
    const restricted = await createProject(asGabriel, {
      title: "Restrito",
      parentId: parent.id,
      isPrivate: true,
    });

    expect(
      (await childrenOf(asGabriel, parent.id)).map((child) => child.id),
    ).toEqual([open.id, restricted.id]);
    expect(
      (await childrenOf(asLucas, parent.id)).map((child) => child.id),
    ).toEqual([open.id]);

    await prisma.projectMember.create({
      data: { orgId: 1n, projectId: BigInt(restricted.id), userId: lucas.id },
    });
    expect(
      (await childrenOf(asLucas, parent.id)).map((child) => child.id),
    ).toEqual([open.id, restricted.id]);
  });
});
