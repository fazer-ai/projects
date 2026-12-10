import { describe, expect, test } from "bun:test";
import {
  applyDropToTask,
  type BoardGroup,
  dropStatus,
  groupInWorkflow,
  groupTasks,
  planDrop,
  taskInGroup,
} from "@/client/lib/taskBoard";
import type { Status, Task } from "@/client/lib/tasks";
import {
  defaultWorkflowOf,
  statusColumns,
  statusesOfWorkflow,
} from "@/client/lib/workflows";

// NOTE: Two workflows: the default one ("1") and a sales one ("2"), in the order the API lists them
// (`GET /statuses?all=true`, the default workflow's first).
function status(
  id: string,
  workflowId: string,
  name: string,
  category: Status["category"],
  sortOrder: number,
): Status {
  return {
    id,
    workflowId,
    name,
    category,
    color: null,
    sortOrder,
    isDefault: false,
    externalId: null,
  };
}

const STATUSES: Status[] = [
  status("1", "1", "A fazer", "TODO", 1),
  status("2", "1", "Em progresso", "IN_PROGRESS", 2),
  status("3", "1", "Concluído", "DONE", 3),
  status("11", "2", "Lead", "BACKLOG", 1),
  status("12", "2", "a fazer ", "TODO", 2),
  status("13", "2", "Negociação", "IN_PROGRESS", 3),
  status("14", "2", "Concluído", "DONE", 4),
];

function task(id: string, statusId: string, projectId = "8"): Task {
  const s = STATUSES.find((item) => item.id === statusId) as Status;
  return {
    id,
    projectId,
    project: { id: projectId, title: "P", kind: "STANDARD" },
    statusId,
    status: {
      id: s.id,
      workflowId: s.workflowId,
      name: s.name,
      category: s.category,
      color: s.color,
    },
    title: `T${id}`,
    priority: 0,
    assignees: [],
    labels: [],
    sortOrder: Number(id) * 1024,
  } as unknown as Task;
}

const names = (groups: BoardGroup[]) => groups.map((g) => g.status?.name);

describe("the workflows of the statuses", () => {
  test("the default workflow is the first one listed, and a workflow's statuses are its own", () => {
    expect(defaultWorkflowOf(STATUSES)).toBe("1");
    expect(statusesOfWorkflow(STATUSES, "2").map((s) => s.id)).toEqual([
      "11",
      "12",
      "13",
      "14",
    ]);
  });

  test("columns over two workflows merge a name and category they share, and the rest keep their place in their own workflow", () => {
    const columns = statusColumns(STATUSES, ["1", "2"]);
    expect(columns.map((c) => c.status.name)).toEqual([
      "Lead",
      "A fazer",
      "Negociação",
      "Em progresso",
      "Concluído",
    ]);
    const toDo = columns.find((c) => c.status.name === "A fazer");
    expect(toDo?.members.map((s) => s.id)).toEqual(["1", "12"]);
  });

  test("two statuses of one workflow alike keep a column each, and only another workflow's join them", () => {
    const columns = statusColumns(
      [
        status("1", "1", "Revisão", "IN_PROGRESS", 1),
        status("2", "1", "revisão", "IN_PROGRESS", 2),
        status("11", "2", "Revisão", "IN_PROGRESS", 1),
      ],
      ["1", "2"],
    );
    expect(columns.map((c) => c.members.map((s) => s.id))).toEqual([
      ["1", "11"],
      ["2"],
    ]);
  });
});

describe("a board grouped by status", () => {
  test("with one workflow, its columns are that workflow's statuses as they are", () => {
    const groups = groupTasks([task("1", "2")], "status", {
      statuses: STATUSES,
    });
    expect(names(groups)).toEqual(["A fazer", "Em progresso", "Concluído"]);
    expect(groups[1]?.taskIds).toEqual(["1"]);
  });

  test("a project's board shows its own workflow's columns even with nothing in them", () => {
    const groups = groupTasks([], "status", {
      statuses: STATUSES,
      workflowId: "2",
    });
    expect(names(groups)).toEqual([
      "Lead",
      "a fazer ",
      "Negociação",
      "Concluído",
    ]);
  });

  test("a board across workflows puts tasks of a shared status in one column", () => {
    const groups = groupTasks(
      [task("1", "1"), task("2", "12", "9"), task("3", "13", "9")],
      "status",
      { statuses: STATUSES },
    );
    const toDo = groups.find((g) => g.status?.name === "A fazer");
    expect(toDo?.taskIds).toEqual(["1", "2"]);
    expect(
      groups.find((g) => g.status?.name === "Negociação")?.taskIds,
    ).toEqual(["3"]);
  });

  test("a drop takes the column's status of the task's own workflow, and a column its workflow lacks takes no drop", () => {
    const sales = task("2", "13", "9");
    const groups = groupTasks([task("1", "1"), sales], "status", {
      statuses: STATUSES,
    });
    const done = groups.find(
      (g) => g.status?.name === "Concluído",
    ) as BoardGroup;
    const inProgress = groups.find(
      (g) => g.status?.name === "Em progresso",
    ) as BoardGroup;
    const from = groups.find((g) => g.status?.name === "Negociação") ?? null;
    const plan = (to: BoardGroup) =>
      planDrop({
        task: sales,
        from,
        to,
        targetOrder: [sales.id],
        order: [sales.id],
        manual: false,
        projectOf: () => "9",
      });
    expect(plan(done)).toEqual({ patch: { statusId: "14" } });
    expect(applyDropToTask(sales, done, from).status).toMatchObject({
      id: "14",
      workflowId: "2",
    });
    expect(plan(inProgress)).toBeNull();
    // NOTE: the board refuses that drop before planning it (TaskBoard's onDrop answers "failed").
    expect(dropStatus(sales, inProgress)).toBeUndefined();
  });

  test("a task of the second workflow saved in a shared column is in it, on its own status", () => {
    const groups = groupTasks(
      [task("1", "1"), task("2", "12", "9")],
      "status",
      {
        statuses: STATUSES,
      },
    );
    const toDo = groups.find((g) => g.status?.name === "A fazer") as BoardGroup;
    expect(taskInGroup(task("2", "12", "9"), toDo)).toBe(true);
    expect(taskInGroup(task("3", "13", "9"), toDo)).toBe(false);
  });

  test("a task created in a shared column takes its status of the destination workflow, and a column without one offers no creation", () => {
    const groups = groupTasks(
      [task("1", "1"), task("2", "13", "9")],
      "status",
      {
        statuses: STATUSES,
      },
    );
    const toDo = groups.find((g) => g.status?.name === "A fazer") as BoardGroup;
    const lead = groups.find((g) => g.status?.name === "Lead") as BoardGroup;
    expect(groupInWorkflow(toDo, "2")?.value).toBe("12");
    expect(groupInWorkflow(toDo, "1")?.value).toBe("1");
    expect(groupInWorkflow(lead, "1")).toBeUndefined();
    expect(groupInWorkflow(null, "1")).toBeNull();
  });
});
