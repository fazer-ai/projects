import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { holdMidday, todayOf } from "./helpers/clock";
import {
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  completeTask,
  createProject,
  createTask,
  okJson,
  patchTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
  TASKS,
  type Task,
  taskActivities,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#272. A PATCH of `statusId` into DONE completes a task through the same
// path as `/complete` (docs/recurrence.md), and now answers the same way: `rolled` when it rolled a
// recurring task, next to the `completionId` it already carried. Like `completionId`, it is absent
// otherwise, so an ordinary PATCH still answers exactly what a GET reads. That is what lets the
// panel's status field follow it with the checkbox's own toast and Undo. Dates relative to
// today, the API clock's, as in recurrence.test.ts.
const TZ = "America/Sao_Paulo";
const tomorrow = () => todayOf(TZ).add({ days: 1 });
const noon = (date: Temporal.PlainDate) => `${date.toString()}T12:00:00-03:00`;

type Rolled = { previousDueAt: string; nextDueAt: string } | null;
type Patched = Task & { completionId?: string; rolled?: Rolled };
type Completed = { task: Task; rolled: Rolled; completionId?: string };

async function setup() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const asGabriel = withCookie(await sessionCookieFor(gabriel));
  const project = await createProject(asGabriel, { title: "Rotina" });
  const done = await statusNamed(asGabriel, "Concluído");
  const daily = async (
    title: string,
    rule: Record<string, unknown> = { spec: "daily" },
  ) => {
    const task = await createTask(asGabriel, {
      title,
      projectId: project.id,
      dueAt: tomorrow().toString(),
    });
    await okJson(
      await json(`${TASKS}/${task.id}/recurrence`, "PUT", rule, asGabriel),
    );
    return task;
  };
  return { asGabriel, project, done, daily };
}

describeIntegration("a status PATCH into DONE answers like /complete", () => {
  holdMidday();
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("a recurring task rolled by the PATCH answers rolled and completionId, as the same roll through /complete does", async () => {
    const { asGabriel, done, daily } = await setup();
    const byPatch = await daily("pelo status");
    const byComplete = await daily("pelo checkbox");
    const patched = await okJson<Patched>(
      await patchTask(asGabriel, byPatch.id, {
        statusId: done.id,
        occurrence: byPatch.dueAt,
      }),
    );
    const completed = await okJson<Completed>(
      await completeTask(asGabriel, byComplete.id, {
        occurrence: byComplete.dueAt,
      }),
    );
    const expected = {
      previousDueAt: noon(tomorrow()),
      nextDueAt: noon(tomorrow().add({ days: 1 })),
    };
    expect(completed.rolled).toEqual(expected);
    expect(patched.rolled).toEqual(expected);
    expect(patched.completionId).toEqual(expect.any(String));
    expect(completed.completionId).toEqual(expect.any(String));
    expect(patched).toMatchObject({ doneAt: null, dueAt: expected.nextDueAt });
    expect(await taskActivities(byPatch.id, "task.rolled")).toHaveLength(1);
  });

  test("an occurrence no longer on screen answers no rolled and rolls nothing", async () => {
    const { asGabriel, done, daily } = await setup();
    const task = await daily("já rolou");
    await okJson(
      await completeTask(asGabriel, task.id, { occurrence: task.dueAt }),
    );
    const stale = await okJson<Patched>(
      await patchTask(asGabriel, task.id, {
        statusId: done.id,
        occurrence: task.dueAt,
      }),
    );
    expect(stale.rolled).toBeUndefined();
    expect(stale.doneAt).toBeNull();
    expect(await taskActivities(task.id, "task.rolled")).toHaveLength(1);
  });

  test("the last occurrence of a series, closed by the PATCH, answers its completionId and no rolled", async () => {
    const { asGabriel, done, daily } = await setup();
    const task = await daily("última", { rrule: "FREQ=DAILY;COUNT=2" });
    await okJson(
      await completeTask(asGabriel, task.id, { occurrence: task.dueAt }),
    );
    const last = noon(tomorrow().add({ days: 1 }));
    const closed = await okJson<Patched>(
      await patchTask(asGabriel, task.id, {
        statusId: done.id,
        occurrence: last,
      }),
    );
    expect(closed.rolled).toBeUndefined();
    expect(closed.completionId).toEqual(expect.any(String));
    expect(closed).toMatchObject({ dueAt: last, doneAt: expect.any(String) });
  });

  test("a plain task closed by the PATCH, and any other PATCH, answer no rolled", async () => {
    const { asGabriel, project, done } = await setup();
    const task = await createTask(asGabriel, {
      title: "simples",
      projectId: project.id,
    });
    const renamed = await okJson<Patched>(
      await patchTask(asGabriel, task.id, { title: "renomeada" }),
    );
    expect(renamed.rolled).toBeUndefined();
    const closed = await okJson<Patched>(
      await patchTask(asGabriel, task.id, { statusId: done.id }),
    );
    expect(closed.rolled).toBeUndefined();
    expect(closed.doneAt).not.toBeNull();
  });
});
