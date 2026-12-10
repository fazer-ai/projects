import { expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData, toolError } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#204, Codex r18 on #213. A move that changes who sees the project, or a
// sub-project that inherits from it, is a change of privacy: only the owner of the moved project or
// an admin makes it (docs/projects.md), through REST, MCP and a merge alike. Before, a member of a
// private parent could move an inheriting child to the root and open it to everyone.

const BASE = "/api/v1/projects";

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
  });
  const ana = await createHuman({
    email: "ana@example.com",
    handle: "ana",
    role: "ADMIN",
  });
  const lucasCookie = await sessionCookieFor(lucas);
  const gabrielCookie = await sessionCookieFor(gabriel);
  return {
    lucas,
    asGabriel: withCookie(gabrielCookie),
    asLucas: withCookie(lucasCookie),
    asAna: withCookie(await sessionCookieFor(ana)),
    lucasKey: (
      await createKeyByCookie(lucasCookie, {
        name: "lucas",
        scopes: ["read", "write"],
      })
    ).token,
    gabrielKey: (
      await createKeyByCookie(gabrielCookie, {
        name: "gabriel",
        scopes: ["read", "write"],
      })
    ).token,
  };
}

const create = async (
  headers: Record<string, string>,
  body: Record<string, unknown>,
) => okJson<{ id: string }>(await json(BASE, "POST", body, headers), 201);

const move = (
  headers: Record<string, string>,
  id: string,
  body: Record<string, unknown>,
) => json(`${BASE}/${id}/move`, "POST", body, headers);

const parentOf = async (id: string) =>
  (
    await prisma.project.findUniqueOrThrow({
      where: { id: BigInt(id) },
      select: { parentId: true },
    })
  ).parentId?.toString() ?? null;

describeIntegration("a move that changes who sees a project (#204)", () => {
  test("a member of a private parent cannot move an inheriting child out of it, by REST or MCP; the owner and an admin can", async () => {
    const { lucas, asGabriel, asLucas, asAna, lucasKey, gabrielKey } =
      await people();
    const closed = await create(asGabriel, {
      title: "Clientes",
      isPrivate: true,
      memberIds: [lucas.id.toString()],
    });
    const child = await create(asGabriel, {
      title: "Contrato",
      parentId: closed.id,
    });
    const sibling = await create(asGabriel, {
      title: "Proposta",
      parentId: closed.id,
    });

    const refused = await move(asLucas, child.id, { parentId: null });
    expect(refused.status).toBe(403);
    expect(await parentOf(child.id)).toBe(closed.id);
    expect(
      await toolError(lucasKey, "project_move", {
        projectId: child.id,
        parentId: null,
      }),
    ).toMatchObject({ code: "forbidden" });
    expect(await parentOf(child.id)).toBe(closed.id);

    // NOTE: a move that keeps who sees it is not a change of privacy: the member still reorders.
    await okJson(
      await move(asLucas, child.id, {
        parentId: closed.id,
        beforeId: sibling.id,
      }),
    );

    const byOwner = await okJson<{ audienceChanged: boolean }>(
      await move(asGabriel, child.id, { parentId: null }),
    );
    expect(byOwner.audienceChanged).toBe(true);
    expect(await parentOf(child.id)).toBeNull();

    const byAdmin = await okJson<{ audienceChanged: boolean }>(
      await move(asAna, child.id, { parentId: closed.id }),
    );
    expect(byAdmin.audienceChanged).toBe(true);
    expect(await parentOf(child.id)).toBe(closed.id);

    const byOwnerMcp = await toolData<{ audienceChanged: boolean }>(
      gabrielKey,
      "project_move",
      { projectId: child.id, parentId: null },
    );
    expect(byOwnerMcp.audienceChanged).toBe(true);
    expect(await parentOf(child.id)).toBeNull();
  });

  test("a member cannot merge a project whose inheriting children would land in another audience; the owner can", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const closed = await create(asGabriel, {
      title: "Clientes",
      isPrivate: true,
      memberIds: [lucas.id.toString()],
    });
    const source = await create(asGabriel, {
      title: "Antigo",
      parentId: closed.id,
    });
    const grandchild = await create(asGabriel, {
      title: "Fase 2",
      parentId: source.id,
    });
    const open = await create(asGabriel, { title: "Produtos" });

    const refused = await json(
      `${BASE}/${source.id}/merge`,
      "POST",
      { intoId: open.id },
      asLucas,
    );
    expect(refused.status).toBe(403);
    expect(await parentOf(grandchild.id)).toBe(source.id);

    await okJson(
      await json(
        `${BASE}/${source.id}/merge`,
        "POST",
        { intoId: open.id },
        asGabriel,
      ),
    );
    expect(await parentOf(grandchild.id)).toBe(open.id);
  });
});
