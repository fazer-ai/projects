import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { people } from "./helpers/collaboration";
import {
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  readTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#418. The task panel says who created the task, so `createdBy` carries
// what the panel draws: the name and the avatar beside the handle and the kind, and for an agent
// whose agent it is (`owner`), as the assignees already do.
describeIntegration("a task's createdBy carries name, avatar and owner", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("a person's task names the person, with no owner", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "Pela pessoa",
      projectId: project.id,
    });
    const read = await readTask(asGabriel, task.id);
    expect(read.createdBy).toMatchObject({
      handle: "gabriel",
      kind: "HUMAN",
      name: "Gabriel",
      avatarUrl: null,
      owner: null,
    });
  });

  test("an agent's task names the agent and whose agent it is", async () => {
    const { gabriel, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const { token } = await createKeyByCookie(await sessionCookieFor(gabriel), {
      name: "agente",
      scopes: ["read", "write"],
    });
    const task = await createTask(withBearer(token), {
      title: "Pelo agente",
      projectId: project.id,
    });
    const read = await readTask(asGabriel, task.id);
    expect(read.createdBy.kind).toBe("AGENT");
    expect(read.createdBy.owner).toMatchObject({
      id: gabriel.id.toString(),
      handle: "gabriel",
      name: "Gabriel",
    });
  });
});
