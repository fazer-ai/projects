import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { remindReviews } from "@/api/features/tasks/reviews/reviews.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { people } from "./helpers/collaboration";
import { api, json } from "./helpers/principals";
import {
  createProject,
  createTask,
  type Headers,
  okJson,
  patchTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  TASKS,
} from "./helpers/tasks";

interface Row {
  action: string;
  meta: { person?: unknown } | null;
}

async function saidBy(headers: Headers, taskId: string, action: string) {
  const { data } = await okJson<{ data: Row[] }>(
    await api(`${TASKS}/${taskId}/activity`, { headers }),
  );
  return data
    .filter((row) => row.action === action)
    .map((row) => row.meta?.person);
}

// NOTE: fazer-ai/projects#1636. Whom a task went to, left, or was asked to review it, named on its history.
describeIntegration("the people a task's activity names", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("an assignee added and removed is named, by the name they have now, and the log keeps the id alone", async () => {
    const { ana, lucas, asGabriel } = await people();
    const task = await createTask(asGabriel, { title: "T" });
    await okJson(
      await patchTask(asGabriel, task.id, {
        assigneeIds: [ana.id.toString(), lucas.id.toString()],
      }),
    );
    await okJson(await patchTask(asGabriel, task.id, { assigneeIds: [] }));
    await prisma.user.update({
      where: { id: ana.id },
      data: { name: "Ana Nova" },
    });
    const both = [
      { handle: "ana", name: "Ana Nova" },
      { handle: "lucas", name: lucas.name },
    ];
    for (const action of ["task.assigned", "task.unassigned"]) {
      const named = await saidBy(asGabriel, task.id, action);
      for (const person of both) expect(named).toContainEqual(person);
    }
    const stored = await prisma.activity.findMany({
      where: { action: { in: ["task.assigned", "task.unassigned"] } },
    });
    expect(stored.length).toBeGreaterThan(0);
    for (const row of stored) expect(row.meta).not.toHaveProperty("person");
  });

  test("a review asked, nudged and reminded names the approver; the word to whoever asked names nobody", async () => {
    const { ana, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "T",
      projectId: project.id,
    });
    await okJson(
      await json(
        `${TASKS}/${task.id}/review`,
        "POST",
        { approverId: ana.id.toString() },
        asGabriel,
      ),
      201,
    );
    const review = await prisma.taskWait.findFirstOrThrow({
      where: { approverId: ana.id },
    });
    // NOTE: asked days ago, so the nudge is allowed and a pass now reminds both sides.
    const asked = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    const old = () =>
      prisma.taskWait.update({
        where: { id: review.id },
        data: { createdAt: asked, approverToldAt: asked },
      });
    await old();
    await okJson(
      await json(
        `${TASKS}/${task.id}/review/nudge`,
        "POST",
        { reviewId: review.id.toString() },
        asGabriel,
      ),
    );
    await old();
    let day = new Date();
    while ([0, 6].includes(day.getDay()))
      day = new Date(day.getTime() + 24 * 60 * 60 * 1000);
    day.setUTCHours(15, 0, 0, 0);
    await remindReviews(day);
    const person = { handle: "ana", name: ana.name };
    expect(await saidBy(asGabriel, task.id, "review.requested")).toEqual([
      person,
    ]);
    expect(await saidBy(asGabriel, task.id, "review.nudged")).toEqual([person]);
    const reminded = await saidBy(asGabriel, task.id, "review.reminded");
    expect(reminded).toHaveLength(2);
    expect(reminded).toContainEqual(person);
    expect(reminded).toContainEqual(undefined);
  });

  test("someone whose account was erased is null, and other rows carry no person", async () => {
    const { ana, asGabriel } = await people();
    const task = await createTask(asGabriel, { title: "T" });
    await okJson(
      await patchTask(asGabriel, task.id, { assigneeIds: [ana.id.toString()] }),
    );
    await prisma.user.update({
      where: { id: ana.id },
      data: { handle: `excluida-${ana.id}`, name: "Conta excluída" },
    });
    expect(await saidBy(asGabriel, task.id, "task.assigned")).toContain(null);
    expect(await saidBy(asGabriel, task.id, "task.created")).toEqual([
      undefined,
    ]);
  });
});
