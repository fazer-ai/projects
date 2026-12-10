import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { search, searchOk, view } from "./helpers/search";
import {
  completeTask,
  createProject,
  createTask,
  type Headers,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

async function gabriel() {
  const person = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const cookie = await sessionCookieFor(person);
  return { cookie, asGabriel: withCookie(cookie) };
}

const byText = (value: string) => ({
  filter: { field: "text", op: "contains", value },
});

const inOrder = (list: Array<{ title: string }>) =>
  list.map((task) => task.title);

// NOTE: The last edit of each task set by hand, oldest first, so the order never depends on the
// wall clock or on how fast the fixtures were written. Far ahead, because a trigger only lets
// `updated_at` move forward (`tasks_updated_at_advances`).
async function editedInOrder(ids: string[]) {
  for (const [index, id] of ids.entries()) {
    const at = new Date(Date.UTC(2100, 0, 1, 12, index));
    await prisma.$executeRaw`UPDATE tasks SET updated_at = ${at} WHERE id = ${BigInt(id)}`;
  }
}

// NOTE: Four tasks for "relatório", each a step down the order: an open title that starts with it,
// a closed one that also starts with it, a title that only contains it, and a description that
// mentions it. Edited in the opposite order, so a sort by last edit lists them backwards.
async function ladder(asGabriel: Headers) {
  const project = await createProject(asGabriel, { title: "Operação" });
  // NOTE: Created bottom up, so neither the manual order nor the id lists them as ranked.
  const described = await createTask(asGabriel, {
    title: "Fechar o mês",
    description: "Anexar o relatório da equipe",
    projectId: project.id,
  });
  const contains = await createTask(asGabriel, {
    title: "Revisar o relatório",
    projectId: project.id,
  });
  const prefixClosed = await createTask(asGabriel, {
    title: "Relatório antigo",
    projectId: project.id,
  });
  expect((await completeTask(asGabriel, prefixClosed.id)).status).toBe(200);
  const prefixOpen = await createTask(asGabriel, {
    title: "Relatório mensal",
    projectId: project.id,
  });
  await createTask(asGabriel, { title: "Outra", projectId: project.id });
  await editedInOrder([
    prefixOpen.id,
    contains.id,
    prefixClosed.id,
    described.id,
  ]);
  return { project, prefixOpen, prefixClosed, contains, described };
}

const LADDER = [
  "Relatório mensal",
  "Relatório antigo",
  "Revisar o relatório",
  "Fechar o mês",
];

// NOTE: fazer-ai/projects#582. A text search ranks by how well each task matches, not by its last
// edit: every picker that searches by text asked for `updatedAt desc` and cut at 8 or 10.
describeIntegration("search ranked by relevance", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("a text search with no sort ranks a title that starts with the text first, open before closed, then the rank, last edit only after", async () => {
    const { asGabriel } = await gabriel();
    await ladder(asGabriel);

    const ranked = await searchOk(asGabriel, byText("relatório"));
    expect(inOrder(ranked.data)).toEqual(LADDER);
    expect(ranked.total).toBe(4);

    const asked = await searchOk(asGabriel, {
      ...byText("relatório"),
      sort: [{ field: "relevance" }],
    });
    expect(inOrder(asked.data)).toEqual(LADDER);

    const short = await getTasks(asGabriel, "relatório", "relevance");
    expect(inOrder(short.data)).toEqual(LADDER);
  });

  test("the prefix ignores case, accents and runs of spaces in the text", async () => {
    const { asGabriel } = await gabriel();
    const project = await createProject(asGabriel, { title: "Operação" });
    const contains = await createTask(asGabriel, {
      title: "Uma proposta comercial",
      projectId: project.id,
    });
    const starts = await createTask(asGabriel, {
      title: "Proposta  Comercial nova",
      projectId: project.id,
    });
    // NOTE: The one that only contains the text is edited last, so the prefix is what puts the
    // other first.
    await editedInOrder([starts.id, contains.id]);
    const page = await searchOk(asGabriel, byText("  PROPOSTA comercial "));
    expect(inOrder(page.data)).toEqual([
      "Proposta  Comercial nova",
      "Uma proposta comercial",
    ]);
  });

  test("a title that starts with the text but for its accents still counts as a prefix, when the description is what matched", async () => {
    const { asGabriel } = await gabriel();
    const project = await createProject(asGabriel, { title: "Operação" });
    const accented = await createTask(asGabriel, {
      title: "Relatório anual",
      description: "ver o relatorio",
      projectId: project.id,
    });
    const contains = await createTask(asGabriel, {
      title: "Revisar relatorio",
      projectId: project.id,
    });
    await editedInOrder([accented.id, contains.id]);
    const page = await searchOk(asGabriel, {
      ...byText("relatorio"),
      sort: [{ field: "relevance" }],
    });
    expect(inOrder(page.data)).toEqual([
      "Relatório anual",
      "Revisar relatorio",
    ]);
  });

  test("two tasks that match alike come most recently edited first, whatever their ids", async () => {
    const { asGabriel } = await gabriel();
    const project = await createProject(asGabriel, { title: "Operação" });
    const older = await createTask(asGabriel, {
      title: "Contrato A",
      projectId: project.id,
    });
    const newer = await createTask(asGabriel, {
      title: "Contrato B",
      projectId: project.id,
    });
    await editedInOrder([newer.id, older.id]);
    const page = await searchOk(asGabriel, {
      ...byText("contrato"),
      sort: [{ field: "relevance" }],
    });
    expect(inOrder(page.data)).toEqual(["Contrato A", "Contrato B"]);
  });

  test("pages one task at a time add up to the whole order, with the same total on every page", async () => {
    const { asGabriel } = await gabriel();
    await ladder(asGabriel);
    const pages: string[] = [];
    for (let offset = 0; offset < 4; offset++) {
      const page = await searchOk(asGabriel, {
        ...byText("relatório"),
        limit: 1,
        offset,
      });
      expect(page.total).toBe(4);
      pages.push(...inOrder(page.data));
    }
    expect(pages).toEqual(LADDER);
    const past = await searchOk(asGabriel, {
      ...byText("relatório"),
      limit: 1,
      offset: 4,
    });
    expect(past.data).toEqual([]);
    expect(past.total).toBe(4);
  });

  test("the task the text names by its id comes first under relevance, counted once", async () => {
    const { asGabriel } = await gabriel();
    const project = await createProject(asGabriel, { title: "Operação" });
    const target = await createTask(asGabriel, {
      title: "Alvo",
      projectId: project.id,
    });
    await createTask(asGabriel, {
      title: `${target.id} na frente`,
      projectId: project.id,
    });
    const page = await searchOk(asGabriel, byText(`#${target.id}`));
    expect(inOrder(page.data)).toEqual(["Alvo", `${target.id} na frente`]);
    expect(page.total).toBe(2);
  });

  test("a task of the filter that no text matches follows the matches", async () => {
    const { asGabriel } = await gabriel();
    const project = await createProject(asGabriel, { title: "Operação" });
    const other = await createProject(asGabriel, { title: "Outro" });
    const loose = await createTask(asGabriel, {
      title: "Sem a palavra",
      projectId: other.id,
    });
    const match = await createTask(asGabriel, {
      title: "Contrato novo",
      projectId: project.id,
    });
    await editedInOrder([match.id, loose.id]);
    const page = await searchOk(asGabriel, {
      filter: {
        or: [
          { field: "text", op: "contains", value: "contrato" },
          { field: "project", op: "eq", value: other.id },
        ],
      },
    });
    expect(inOrder(page.data)).toEqual(["Contrato novo", "Sem a palavra"]);
  });

  test("a task that entered through another branch of an or never climbs over a match by its title", async () => {
    const { asGabriel } = await gabriel();
    const project = await createProject(asGabriel, { title: "Operação" });
    const other = await createProject(asGabriel, { title: "Outro" });
    // NOTE: Accents are compared as written by the text match, so "relatorio" does not match this
    // title; it is in the list only through its project.
    const loose = await createTask(asGabriel, {
      title: "Relatório anual",
      projectId: other.id,
    });
    const match = await createTask(asGabriel, {
      title: "Revisar relatorio",
      projectId: project.id,
    });
    await editedInOrder([match.id, loose.id]);
    const page = await searchOk(asGabriel, {
      filter: {
        or: [
          { field: "text", op: "contains", value: "relatorio" },
          { field: "project", op: "eq", value: other.id },
        ],
      },
      sort: [{ field: "relevance" }],
    });
    expect(inOrder(page.data)).toEqual([
      "Revisar relatorio",
      "Relatório anual",
    ]);
  });

  test("a saved view cannot be created or changed into relevance without a text", async () => {
    const { asGabriel } = await gabriel();
    const refused = await json(
      "/api/v1/saved-views",
      "POST",
      {
        name: "Sem texto",
        filter: { and: [] },
        sort: [{ field: "relevance" }],
      },
      asGabriel,
    );
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { path: string }).path).toBe(
      "/sort/0/field",
    );
    const created = await json(
      "/api/v1/saved-views",
      "POST",
      {
        name: "Relatórios",
        filter: { field: "text", op: "contains", value: "relatório" },
        sort: [{ field: "relevance" }],
      },
      asGabriel,
    );
    expect(created.status).toBe(201);
    const view = (await created.json()) as { id: string };
    const emptied = await json(
      `/api/v1/saved-views/${view.id}`,
      "PATCH",
      { filter: { and: [] } },
      asGabriel,
    );
    expect(emptied.status).toBe(422);
    const tasks = await api(`/api/v1/saved-views/${view.id}/tasks`, {
      headers: asGabriel,
    });
    expect(tasks.status).toBe(200);
  });

  test("relevance without a text, with another sort item, descending, or on a view is a 422", async () => {
    const { asGabriel } = await gabriel();
    const cases: Array<[unknown, string]> = [
      [{ sort: [{ field: "relevance" }] }, "/sort/0/field"],
      [
        {
          ...byText("x"),
          sort: [{ field: "relevance" }, { field: "title" }],
        },
        "/sort/0",
      ],
      [
        { ...byText("x"), sort: [{ field: "relevance", dir: "desc" }] },
        "/sort/0",
      ],
    ];
    for (const [body, path] of cases) {
      const res = await search(asGabriel, body);
      expect(`${JSON.stringify(body)}: ${res.status}`).toBe(
        `${JSON.stringify(body)}: 422`,
      );
      expect(((await res.json()) as { path: string }).path).toBe(path);
    }
    const mine = await view(asGabriel, "mine", "?sort=relevance");
    expect(mine.status).toBe(422);
  });

  test("an explicit sort still wins over the default", async () => {
    const { asGabriel } = await gabriel();
    await ladder(asGabriel);
    const page = await searchOk(asGabriel, {
      ...byText("relatório"),
      sort: [{ field: "updatedAt", dir: "desc" }],
    });
    expect(inOrder(page.data)).toEqual([
      "Fechar o mês",
      "Relatório antigo",
      "Revisar o relatório",
      "Relatório mensal",
    ]);
  });

  test("tasks_search ranks a text search by relevance, and takes it in the short form", async () => {
    const { asGabriel, cookie } = await gabriel();
    await ladder(asGabriel);
    const key = await createKeyByCookie(cookie, {
      name: "claude",
      scopes: ["read"],
    });
    for (const args of [
      byText("relatório"),
      { ...byText("relatório"), sort: "relevance" },
    ]) {
      const found = await toolData<{ data: Array<{ title: string }> }>(
        key.token,
        "tasks_search",
        args,
      );
      expect(inOrder(found.data)).toEqual(LADDER);
    }
  });
});

async function getTasks(headers: Headers, text: string, sort: string) {
  const query = new URLSearchParams({
    filter: JSON.stringify({ field: "text", op: "contains", value: text }),
    sort,
  });
  const res = await api(`/api/v1/tasks?${query}`, { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as { data: Array<{ title: string }> };
}
