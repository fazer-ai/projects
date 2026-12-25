import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { compactTasksIn } from "@/api/features/mcp/tools/compact-task";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData, toolError } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
} from "./helpers/principals";
import {
  createLabel,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: Saved views over MCP, over the same services as `saved-views.controller.ts`: each read
// answers what its REST twin answers for the same key, and each write is read back through REST.

const VIEWS = "/api/v1/saved-views";

interface SavedView {
  id: string;
  ownerId: string | null;
  shared: boolean;
  name: string;
  slug: string;
  filter: unknown;
  sort: Array<{ field: string; dir: string }>;
  groupBy: string | null;
  layout: string;
  externalId: string | null;
  createdAt: string;
  updatedAt: string;
}

const MINE_OPEN = {
  and: [
    { field: "assignee", op: "eq", value: "me" },
    { field: "done", op: "eq", value: false },
  ],
};

async function keysOf(params: {
  email: string;
  handle: string;
  role?: "USER" | "ADMIN";
}) {
  const person = await createHuman(params);
  const cookie = await sessionCookieFor(person);
  const mint = async (scopes: string[], expiresAt?: string) =>
    (
      await createKeyByCookie(cookie, {
        name: scopes.join("-"),
        scopes,
        ...(expiresAt ? { expiresAt } : {}),
      })
    ).token;
  return {
    id: person.id.toString(),
    token: await mint(["read", "write"]),
    readOnly: () => mint(["read"]),
    admin: () =>
      mint(
        ["read", "write", "admin"],
        new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      ),
  };
}

async function people() {
  return {
    gabriel: await keysOf({
      email: "gabriel@example.com",
      handle: "gabriel",
    }),
    lucas: await keysOf({ email: "lucas@example.com", handle: "lucas" }),
    chefe: await keysOf({
      email: "chefe@example.com",
      handle: "chefe",
      role: "ADMIN",
    }),
  };
}

async function rest<T>(token: string, path: string, status = 200): Promise<T> {
  return okJson<T>(await api(path, { headers: withBearer(token) }), status);
}

async function restCreate(token: string, body: unknown): Promise<SavedView> {
  return okJson<SavedView>(
    await json(VIEWS, "POST", body, withBearer(token)),
    201,
  );
}

describeIntegration("saved views over MCP", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  // NOTE: fazer-ai/projects#1049.
  test("an incomplete imported view is named by saved_views_list, refused by saved_view_tasks and completed by saved_view_update", async () => {
    const { gabriel } = await people();
    const label = await createLabel(withBearer(gabriel.token), {
      title: "urgente",
    });
    const { id } = await prisma.savedView.create({
      data: {
        orgId: 1n,
        ownerId: BigInt(gabriel.id),
        name: "Importada",
        slug: "importada",
        filter: {
          field: "label",
          op: "eq",
          value: { missing: 1, name: "Urgente", workflow: null },
        },
      },
      select: { id: true },
    });
    const viewId = id.toString();
    const { data } = await toolData<{ data: Array<{ missing: unknown }> }>(
      gabriel.token,
      "saved_views_list",
    );
    expect(data[0]?.missing).toEqual([
      expect.objectContaining({ ref: 1, field: "label", name: "Urgente" }),
    ]);
    const refused = await toolError(gabriel.token, "saved_view_tasks", {
      viewId,
    });
    expect(refused.code).toBe("unprocessable");
    expect(JSON.stringify(refused)).toContain("Urgente");
    const { after } = await toolData<{ after: { missing: unknown } }>(
      gabriel.token,
      "saved_view_update",
      { viewId, filter: { field: "label", op: "eq", value: label.id } },
    );
    expect(after.missing).toEqual([]);
    expect(
      await toolData(gabriel.token, "saved_view_tasks", { viewId }),
    ).toMatchObject({ data: [], total: 0 });
  });

  test("saved_views_list and saved_view_tasks answer what their REST twins answer for the same key", async () => {
    const { gabriel, chefe } = await people();
    const asGabriel = withBearer(gabriel.token);
    await createTask(asGabriel, {
      title: "Pagar DAS",
      dueAt: "2026-11-05",
      assigneeIds: [gabriel.id],
    });
    await createTask(asGabriel, {
      title: "Enviar proposta",
      dueAt: "2026-11-03",
      assigneeIds: [gabriel.id],
    });
    await createTask(asGabriel, { title: "De ninguém" });
    const mine = await restCreate(gabriel.token, {
      name: "Minhas abertas",
      filter: MINE_OPEN,
      sort: [{ field: "dueAt", dir: "asc" }],
    });
    const shared = await restCreate(await chefe.admin(), {
      name: "Tudo",
      filter: { and: [] },
      shared: true,
    });

    const listed = await toolData<{ data: SavedView[] }>(
      gabriel.token,
      "saved_views_list",
    );
    expect(listed).toEqual(
      await rest<{ data: SavedView[] }>(gabriel.token, VIEWS),
    );
    expect(listed.data.map((view) => view.id)).toEqual([mine.id, shared.id]);
    for (const view of listed.data) {
      expect(view).toEqual(
        await rest<SavedView>(gabriel.token, `${VIEWS}/${view.id}`),
      );
    }

    for (const [viewId, query] of [
      [mine.id, ""],
      [shared.id, "?limit=2&offset=1"],
    ] as const) {
      const args =
        query === ""
          ? { viewId }
          : { viewId: `#${viewId}`, limit: 2, offset: 1 };
      const tool = await toolData(gabriel.token, "saved_view_tasks", args);
      const twin = await rest<Record<string, unknown>>(
        gabriel.token,
        `${VIEWS}/${viewId}/tasks${query}`,
      );
      expect(tool).toEqual(compactTasksIn(twin));
    }
    const mineTasks = await toolData<{
      data: Array<{ title: string }>;
      total: number;
    }>(gabriel.token, "saved_view_tasks", { viewId: Number(mine.id) });
    expect(mineTasks.total).toBe(2);
    expect(mineTasks.data.map((task) => task.title)).toEqual([
      "Enviar proposta",
      "Pagar DAS",
    ]);
  });

  test("saved_view_create, saved_view_update and saved_view_delete write what REST reads back", async () => {
    const { gabriel } = await people();

    const { created } = await toolData<{ created: SavedView }>(
      gabriel.token,
      "saved_view_create",
      { name: "Minhas da semana", filter: MINE_OPEN, sort: "dueAt,-priority" },
    );
    expect(created).toMatchObject({
      ownerId: gabriel.id,
      shared: false,
      name: "Minhas da semana",
      slug: "minhas-da-semana",
      filter: MINE_OPEN,
      sort: [
        { field: "dueAt", dir: "asc" },
        { field: "priority", dir: "desc" },
      ],
      groupBy: null,
      layout: "list",
      externalId: null,
    });
    expect(
      await rest<SavedView>(gabriel.token, `${VIEWS}/${created.id}`),
    ).toEqual(created);

    const updated = await toolData<{ before: SavedView; after: SavedView }>(
      gabriel.token,
      "saved_view_update",
      {
        viewId: `#${created.id}`,
        layout: "kanban",
        groupBy: "status",
        externalId: "semana",
      },
    );
    expect(updated.before).toEqual(created);
    expect(updated.after).toMatchObject({
      ...created,
      layout: "kanban",
      groupBy: "status",
      externalId: "semana",
      updatedAt: expect.any(String),
    });
    expect(
      await rest<SavedView>(gabriel.token, `${VIEWS}/${created.id}`),
    ).toEqual(updated.after);

    const cleared = await toolData<{ after: SavedView }>(
      gabriel.token,
      "saved_view_update",
      { viewId: created.id, groupBy: null, externalId: null },
    );
    expect(cleared.after).toMatchObject({ groupBy: null, externalId: null });

    expect(
      (
        await toolError(gabriel.token, "saved_view_delete", {
          viewId: created.id,
        })
      ).code,
    ).toBe("confirmation_required");
    const deleted = await toolData<{ before: SavedView; after: null }>(
      gabriel.token,
      "saved_view_delete",
      { viewId: created.id, confirm: true },
    );
    expect(deleted).toEqual({ before: cleared.after, after: null });
    expect(
      (
        await api(`${VIEWS}/${created.id}`, {
          headers: withBearer(gabriel.token),
        })
      ).status,
    ).toBe(404);
    expect(
      (await toolData<{ data: SavedView[] }>(gabriel.token, "saved_views_list"))
        .data,
    ).toEqual([]);
  });

  test("someone else's personal view is not_found to every tool, as REST answers 404", async () => {
    const { gabriel, lucas } = await people();
    const theirs = await restCreate(lucas.token, {
      name: "Do Lucas",
      filter: MINE_OPEN,
    });

    expect(
      (await toolData<{ data: SavedView[] }>(gabriel.token, "saved_views_list"))
        .data,
    ).toEqual([]);
    for (const [name, args] of [
      ["saved_view_tasks", { viewId: theirs.id }],
      ["saved_view_update", { viewId: theirs.id, name: "Meu agora" }],
      ["saved_view_delete", { viewId: theirs.id, confirm: true }],
      ["saved_view_tasks", { viewId: "99999999999999999999" }],
    ] as const) {
      expect(
        `${name}: ${(await toolError(gabriel.token, name, args)).code}`,
      ).toBe(`${name}: not_found`);
    }
    expect(
      (
        await api(`${VIEWS}/${theirs.id}/tasks`, {
          headers: withBearer(gabriel.token),
        })
      ).status,
    ).toBe(404);
    expect(await rest<SavedView>(lucas.token, `${VIEWS}/${theirs.id}`)).toEqual(
      theirs,
    );
  });

  test("the refusals are the REST ones: a taken slug, a filter it cannot read, a shared view without admin, a read-only key", async () => {
    const { gabriel, chefe } = await people();
    const { created } = await toolData<{ created: SavedView }>(
      gabriel.token,
      "saved_view_create",
      { name: "Semana", filter: MINE_OPEN },
    );
    const other = await restCreate(gabriel.token, {
      name: "Outra",
      filter: MINE_OPEN,
    });

    expect(
      (
        await toolError(gabriel.token, "saved_view_create", {
          name: "Semana",
          filter: MINE_OPEN,
        })
      ).code,
    ).toBe("conflict");
    expect(
      (
        await json(
          VIEWS,
          "POST",
          { name: "Semana", filter: MINE_OPEN },
          withBearer(gabriel.token),
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await toolError(gabriel.token, "saved_view_update", {
          viewId: other.id,
          slug: "semana",
        })
      ).code,
    ).toBe("conflict");

    const unreadable = await toolError(gabriel.token, "saved_view_create", {
      name: "Quebrada",
      filter: { and: [{ field: "nope", op: "eq", value: 1 }] },
    });
    expect(unreadable.code).toBe("unprocessable");
    expect(unreadable.message).toContain("/filter/and/0");

    expect(
      (
        await toolError(gabriel.token, "saved_view_create", {
          name: "De todos",
          filter: MINE_OPEN,
          shared: true,
        })
      ).code,
    ).toBe("forbidden");
    const adminToken = await chefe.admin();
    const { created: shared } = await toolData<{ created: SavedView }>(
      adminToken,
      "saved_view_create",
      { name: "De todos", filter: MINE_OPEN, shared: true },
    );
    expect(shared).toMatchObject({ ownerId: null, shared: true });
    for (const [name, args] of [
      ["saved_view_update", { viewId: shared.id, name: "Meu" }],
      ["saved_view_delete", { viewId: shared.id, confirm: true }],
    ] as const) {
      expect(
        `${name}: ${(await toolError(gabriel.token, name, args)).code}`,
      ).toBe(`${name}: forbidden`);
    }
    expect(
      (
        await toolData<{ after: SavedView }>(adminToken, "saved_view_update", {
          viewId: shared.id,
          layout: "gantt",
        })
      ).after.layout,
    ).toBe("gantt");

    const readOnly = await gabriel.readOnly();
    for (const [name, args] of [
      ["saved_view_create", { name: "Lendo", filter: MINE_OPEN }],
      ["saved_view_update", { viewId: created.id, name: "Lendo" }],
      ["saved_view_delete", { viewId: created.id, confirm: true }],
    ] as const) {
      expect(`${name}: ${(await toolError(readOnly, name, args)).code}`).toBe(
        `${name}: forbidden`,
      );
    }
    expect(
      (await toolData<{ data: SavedView[] }>(readOnly, "saved_views_list")).data
        .map((view) => view.name)
        .sort(),
    ).toEqual(["De todos", "Outra", "Semana"]);
  });
});
