import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { restoreClock, setClock } from "./helpers/clock";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  completeTask,
  createProject,
  createTask,
  type Headers,
  okJson,
  patchTask,
  type Recurrence,
  reorderTasks,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
  TASKS,
  type Task,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#358. The roll's reference is `max(end of the due day, end of today)`
// (docs/recurrence.md), and "today" is the injectable `clock.now`, never the machine's date. The
// clock is pinned years before the real date, so a path that still reads the wall clock pushes the
// next occurrence into the present and fails on any day the suite runs, not only on some Mondays.

// NOTE: Monday 6 January 2020, 10:00 in São Paulo.
const PINNED = new Date("2020-01-06T10:00:00-03:00");
const MONDAY = "2020-01-06";
const NEXT_MONDAY = "2020-01-13T12:00:00-03:00";

interface RuleBody extends Recurrence {
  next: string[];
}

async function setup() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const asGabriel = withCookie(await sessionCookieFor(gabriel));
  const project = await createProject(asGabriel, { title: "Rotina" });
  return { asGabriel, project };
}

async function weeklyOnMonday(headers: Headers, projectId: string) {
  const task = await createTask(headers, {
    title: "Relatório semanal",
    projectId,
    dueAt: MONDAY,
  });
  const rule = await okJson<RuleBody>(
    await json(
      `${TASKS}/${task.id}/recurrence`,
      "PUT",
      { spec: "weekly:seg" },
      headers,
    ),
  );
  return { task, rule };
}

describeIntegration("recurrence reads the injected clock", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterEach(restoreClock);

  test("completing, a PATCH into DONE and a drag into DONE all roll from the pinned today", async () => {
    const { asGabriel, project } = await setup();
    const done = await statusNamed(asGabriel, "Concluído");
    setClock(PINNED);

    const completed = await weeklyOnMonday(asGabriel, project.id);
    const result = await okJson<{ task: Task }>(
      await completeTask(asGabriel, completed.task.id),
    );
    expect(result.task.dueAt).toBe(NEXT_MONDAY);

    const patched = await weeklyOnMonday(asGabriel, project.id);
    const afterPatch = await okJson<Task>(
      await patchTask(asGabriel, patched.task.id, { statusId: done.id }),
    );
    expect(afterPatch.dueAt).toBe(NEXT_MONDAY);

    const dragged = await weeklyOnMonday(asGabriel, project.id);
    const { data } = await okJson<{ data: Task[] }>(
      await reorderTasks(asGabriel, {
        ids: [dragged.task.id],
        statusId: done.id,
      }),
    );
    expect(data[0]?.dueAt).toBe(NEXT_MONDAY);
  });

  test("the next dates PUT and the previews answer start from the pinned today", async () => {
    const { asGabriel, project } = await setup();
    setClock(PINNED);

    const { task, rule } = await weeklyOnMonday(asGabriel, project.id);
    expect(rule.next[0]).toBe(NEXT_MONDAY);

    const preview = await okJson<RuleBody>(
      await api(`${TASKS}/${task.id}/recurrence/preview?count=1`, {
        headers: asGabriel,
      }),
    );
    expect(preview.next).toEqual([NEXT_MONDAY]);

    // NOTE: no `dtstart`, so the series starts today, which is the pinned Monday.
    const spec = await okJson<RuleBody>(
      await json(
        "/api/v1/recurrence/preview",
        "POST",
        { spec: "weekly:seg", tz: "America/Sao_Paulo" },
        asGabriel,
      ),
    );
    expect(spec.next[0]).toBe(`${MONDAY}T12:00:00-03:00`);
  });
});
