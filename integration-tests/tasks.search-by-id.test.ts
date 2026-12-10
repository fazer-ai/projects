import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { toolData } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { searchOk, titles } from "./helpers/search";
import {
  completeTask,
  createProject,
  createTask,
  deleteTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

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
  const gabrielCookie = await sessionCookieFor(gabriel);
  return {
    gabrielCookie,
    asGabriel: withCookie(gabrielCookie),
    asLucas: withCookie(await sessionCookieFor(lucas)),
  };
}

const byText = (value: string) => ({
  filter: { field: "text", op: "contains", value },
});

// NOTE: fazer-ai/projects#450. A search whose text is a task's id, with or without `#`, or the
// task's link, finds that task, first, ahead of whatever the words match.
describeIntegration("search by a task's id", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("the id, #id and the task's link find it, first and counted once, even under a sort by update", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Operação" });
    const target = await createTask(asGabriel, {
      title: "Alvo",
      projectId: project.id,
    });
    const mentions = await createTask(asGabriel, {
      title: `Ver a ${target.id} depois`,
      projectId: project.id,
    });
    await createTask(asGabriel, { title: "Outra", projectId: project.id });

    for (const value of [
      target.id,
      `#${target.id}`,
      ` #${target.id} `,
      `/t/${target.id}`,
      `https://projects.fazer.ai/t/${target.id}`,
      `http://localhost:3000/t/${target.id}?tab=activity#c12`,
    ]) {
      const page = await searchOk(asGabriel, {
        ...byText(value),
        sort: [{ field: "updatedAt", dir: "desc" }],
      });
      expect(`${value}: ${titles(page.data)[0]}`).toBe(`${value}: Alvo`);
      expect(new Set(titles(page.data)).size).toBe(page.data.length);
      expect(titles(page.data)).not.toContain("Outra");
      expect(page.total).toBe(page.data.length);
    }

    // NOTE: A page past the pinned task starts with the words' matches, and the total stays the
    // same on every page.
    const second = await searchOk(asGabriel, {
      ...byText(target.id),
      sort: [{ field: "updatedAt", dir: "desc" }],
      limit: 1,
      offset: 1,
    });
    expect(titles(second.data)).toEqual([mentions.title]);
    expect(second.total).toBe(2);
    const first = await searchOk(asGabriel, {
      ...byText(target.id),
      limit: 1,
    });
    expect(titles(first.data)).toEqual(["Alvo"]);
    expect(first.total).toBe(2);
  });

  test("an id the caller cannot see, one in the trash, zero and one past bigint find nothing", async () => {
    const { asGabriel, asLucas } = await people();
    const secret = await createProject(asLucas, {
      title: "Privado do Lucas",
      isPrivate: true,
    });
    const hidden = await createTask(asLucas, {
      title: "segredo",
      projectId: secret.id,
    });
    const mine = await createProject(asGabriel, { title: "Meu" });
    const trashed = await createTask(asGabriel, {
      title: "lixo",
      projectId: mine.id,
    });
    expect((await deleteTask(asGabriel, trashed.id)).status).toBe(200);

    for (const value of [
      hidden.id,
      `#${hidden.id}`,
      `/t/${hidden.id}`,
      trashed.id,
      "#0",
      "#9223372036854775808",
      "#99999999999999999999",
    ]) {
      const page = await searchOk(asGabriel, byText(value));
      expect(`${value}: ${page.total}`).toBe(`${value}: 0`);
    }
    const owner = await searchOk(asLucas, byText(`#${hidden.id}`));
    expect(titles(owner.data)).toEqual(["segredo"]);
  });

  test("the id is one more match of the text condition: the rest of the filter still applies", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Operação" });
    const done = await createTask(asGabriel, {
      title: "Feita",
      projectId: project.id,
    });
    await completeTask(asGabriel, done.id);
    const open = { field: "done", op: "eq", value: false };
    const narrowed = await searchOk(asGabriel, {
      filter: {
        and: [{ field: "text", op: "contains", value: `#${done.id}` }, open],
      },
    });
    expect(narrowed.total).toBe(0);
    const either = await searchOk(asGabriel, {
      filter: {
        or: [{ field: "text", op: "contains", value: `#${done.id}` }, open],
      },
    });
    expect(titles(either.data)).toContain("Feita");
  });

  test("tasks_search over MCP finds the task by #id like the route", async () => {
    const { asGabriel, gabrielCookie } = await people();
    const project = await createProject(asGabriel, { title: "Operação" });
    const target = await createTask(asGabriel, {
      title: "Alvo",
      projectId: project.id,
    });
    const key = await createKeyByCookie(gabrielCookie, {
      name: "claude",
      scopes: ["read"],
    });
    const found = await toolData<{ data: Array<{ title: string }> }>(
      key.token,
      "tasks_search",
      byText(`#${target.id}`),
    );
    expect(found.data.map((task) => task.title)).toEqual(["Alvo"]);
  });
});
