import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { buildGantt, ganttChange } from "@/client/lib/gantt";
import type { Task as ClientTask } from "@/client/lib/tasks";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { searchOk } from "./helpers/search";
import {
  completeTask,
  createProject,
  createTask,
  type Headers,
  okJson,
  patchTask,
  readTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  TASKS,
  type Task,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#89 against the real app: the writes the Gantt makes (`ganttChange`, the
// same function the chart calls) land on the days dragged, whatever the hour or the kind of date,
// moving a recurring task's current occurrence leaves its series where it was, and the chart's rows
// and unscheduled group are exactly the tasks the list's search answers.

const TZ = "America/Sao_Paulo";
const today = () => Temporal.Now.plainDateISO(TZ);
const noon = (date: Temporal.PlainDate) => `${date.toString()}T12:00:00-03:00`;

async function setup() {
  const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
  const headers = withCookie(await sessionCookieFor(ana));
  const project = await createProject(headers, { title: "Curso" });
  return { headers, project };
}

async function moved(
  headers: Headers,
  task: Task,
  edit: Parameters<typeof ganttChange>[1],
): Promise<Task> {
  const change = ganttChange(task as unknown as ClientTask, edit, TZ);
  if (!change) throw new Error("the Gantt asked for no change");
  return okJson<Task>(await patchTask(headers, task.id, change.patch));
}

describeIntegration("the Gantt's writes and reads through the real app", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("a whole-day bar and a late exact time both move by exactly the days dragged, on the reader's calendar", async () => {
    const { headers, project } = await setup();
    const d = today().add({ days: 10 });
    const range = await createTask(headers, {
      title: "Gravar",
      projectId: project.id,
      startAt: d.toString(),
      dueAt: d.add({ days: 4 }).toString(),
    });
    const after = await moved(headers, range, { kind: "move", days: 2 });
    expect(after.startAt).toBe(noon(d.add({ days: 2 })));
    expect(after.dueAt).toBe(noon(d.add({ days: 6 })));
    expect(after.allDay).toBe(true);

    const late = await createTask(headers, {
      title: "Live",
      projectId: project.id,
      dueAt: `${d.toString()}T23:30:00-03:00`,
    });
    const lateAfter = await moved(headers, late, { kind: "move", days: 1 });
    expect(lateAfter.dueAt).toBe(
      `${d.add({ days: 1 }).toString()}T23:30:00-03:00`,
    );
    expect(lateAfter.allDay).toBe(false);

    const stretched = await moved(headers, after, { kind: "end", days: -1 });
    expect(stretched.startAt).toBe(noon(d.add({ days: 2 })));
    expect(stretched.dueAt).toBe(noon(d.add({ days: 5 })));
  });

  test("moving a recurring task's bar moves this occurrence only: completing it goes to the series' next date", async () => {
    const { headers, project } = await setup();
    const due = today().add({ days: 10 });
    const created = await createTask(headers, {
      title: "Métricas",
      projectId: project.id,
      dueAt: due.toString(),
    });
    await okJson(
      await json(
        `${TASKS}/${created.id}/recurrence`,
        "PUT",
        { spec: "weekly" },
        headers,
      ),
    );
    const before = await prisma.taskRecurrence.findUnique({
      where: { taskId: BigInt(created.id) },
    });
    const task = await readTask(headers, created.id);
    const after = await moved(headers, task, { kind: "move", days: 2 });
    expect(after.dueAt).toBe(noon(due.add({ days: 2 })));
    expect(
      await prisma.taskRecurrence.findUnique({
        where: { taskId: BigInt(created.id) },
      }),
    ).toEqual(before);

    const completed = await okJson<{ task: Task }>(
      await completeTask(headers, created.id),
    );
    expect(completed.task.dueAt).toBe(noon(due.add({ days: 7 })));
  });

  test("the chart's rows and its unscheduled group are exactly the tasks the list's search answers", async () => {
    const { headers, project } = await setup();
    const d = today();
    const parent = await createTask(headers, {
      title: "Gravar",
      projectId: project.id,
      startAt: d.toString(),
      dueAt: d.add({ days: 3 }).toString(),
    });
    const child = await createTask(headers, {
      title: "Aula",
      projectId: project.id,
      dueAt: d.add({ days: 1 }).toString(),
    });
    await okJson(
      await json(
        `${TASKS}/${child.id}/links`,
        "POST",
        { toTaskId: parent.id, kind: "SUBTASK_OF" },
        headers,
      ),
      201,
    );
    const next = await createTask(headers, {
      title: "Editar",
      projectId: project.id,
      dueAt: d.add({ days: 5 }).toString(),
    });
    await okJson(
      await json(
        `${TASKS}/${parent.id}/links`,
        "POST",
        { toTaskId: next.id, kind: "BLOCKS" },
        headers,
      ),
      201,
    );
    await createTask(headers, { title: "Sem data", projectId: project.id });

    const page = await searchOk(headers, {
      filter: { field: "project", op: "eq", value: project.id },
      limit: 200,
    });
    const model = buildGantt(page.data as unknown as ClientTask[], TZ);
    const shown = [
      ...model.rows.map((row) => row.task.id),
      ...model.unscheduled.map((task) => task.id),
    ].sort();
    expect(shown).toEqual(page.data.map((task) => task.id).sort());
    expect(page.total).toBe(4);
    expect(model.rows.map((row) => [row.task.title, row.depth])).toEqual([
      ["Gravar", 0],
      ["Aula", 1],
      ["Editar", 0],
    ]);
    expect(model.links).toEqual([
      expect.objectContaining({ kind: "BLOCKS", from: parent.id, to: next.id }),
    ]);
    expect(model.unscheduled.map((task) => task.title)).toEqual(["Sem data"]);
  });
});
