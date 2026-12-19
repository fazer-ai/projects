import { describe, expect, test } from "bun:test";
import {
  applyDropToTask,
  type BoardGroup,
  groupTasks,
  planDrop,
  projectFilter,
  readSubprojects,
  type SubprojectNode,
  subprojectRootOf,
  subtreeFilter,
  taskInGroup,
  writeSubprojects,
} from "@/client/lib/taskBoard";
import type { Task } from "@/client/lib/tasks";
import { mineFilter, openFilter } from "@/shared/view-filters";

// NOTE: YouTube (10) with three children whose manual order is not their alphabetical one, and a
// grandchild (14) under Roteiro. Outro (20) is another root, outside the subtree.
const NODES: SubprojectNode[] = [
  {
    id: "10",
    parentId: null,
    title: "YouTube",
    kind: "STANDARD",
    sortOrder: 1,
  },
  {
    id: "11",
    parentId: "10",
    title: "Roteiro",
    kind: "STANDARD",
    sortOrder: 2048,
  },
  {
    id: "12",
    parentId: "10",
    title: "Ideias",
    kind: "STANDARD",
    sortOrder: 1024,
  },
  {
    id: "13",
    parentId: "10",
    title: "Edição",
    kind: "STANDARD",
    sortOrder: 3072,
  },
  {
    id: "14",
    parentId: "11",
    title: "Rascunhos",
    kind: "STANDARD",
    sortOrder: 1,
  },
  { id: "20", parentId: null, title: "Outro", kind: "STANDARD", sortOrder: 2 },
];

function task(id: string, projectId: string): Task {
  const node = NODES.find((item) => item.id === projectId);
  return {
    id,
    projectId,
    project: {
      id: projectId,
      title: node?.title ?? `P${projectId}`,
      kind: "STANDARD",
    },
    statusId: "2",
    status: {
      id: "2",
      workflowId: "1",
      name: "A fazer",
      category: "TODO",
      color: null,
    },
    title: `T${id}`,
    priority: 0,
    assignees: [],
    labels: [],
    sortOrder: Number(id) * 1024,
  } as unknown as Task;
}

const context = {
  statuses: [],
  subprojects: { rootId: "10", nodes: NODES },
};

function columns(tasks: Task[]) {
  return groupTasks(tasks, "subproject", context);
}

describe("grouping by subproject", () => {
  test("the project first, then its children in the tree's order, empty ones too", () => {
    const groups = columns([task("1", "13"), task("2", "10")]);
    expect(groups.map((group) => [group.value, group.taskIds])).toEqual([
      ["10", ["2"]],
      ["12", []],
      ["11", []],
      ["13", ["1"]],
    ]);
    expect(groups.map((group) => group.project?.title)).toEqual([
      "YouTube",
      "Ideias",
      "Roteiro",
      "Edição",
    ]);
  });

  test("a grandchild's task sits in the column of the child it descends from", () => {
    const groups = columns([task("1", "14"), task("2", "11")]);
    expect(groups.find((group) => group.value === "11")?.taskIds).toEqual([
      "1",
      "2",
    ]);
    expect(groups).toHaveLength(4);
  });

  test("a task of a project the tree does not show gets its own column, after the children", () => {
    const groups = columns([task("1", "99")]);
    expect(groups.map((group) => [group.value, group.taskIds])).toEqual([
      ["10", []],
      ["12", []],
      ["11", []],
      ["13", []],
      ["99", ["1"]],
    ]);
  });

  test("a project's own task never lands in a child's column, nor a child's in the project's", () => {
    const groups = columns([task("1", "10"), task("2", "12")]);
    const root = groups[0] as BoardGroup;
    const ideias = groups[1] as BoardGroup;
    expect(taskInGroup(task("1", "10"), root)).toBe(true);
    expect(taskInGroup(task("1", "10"), ideias)).toBe(false);
    expect(taskInGroup(task("2", "12"), ideias)).toBe(true);
    expect(taskInGroup(task("3", "14"), groups[2] as BoardGroup)).toBe(true);
  });
});

describe("dropping on a subproject column", () => {
  const groups = columns([]);
  const column = (value: string) =>
    groups.find((group) => group.value === value) as BoardGroup;

  test("another column moves the task to that project", () => {
    expect(
      planDrop({
        task: task("1", "12"),
        from: column("12"),
        to: column("13"),
        targetOrder: ["1"],
        order: ["1"],
        manual: true,
        projectOf: () => "12",
      }),
    ).toEqual({ move: { projectId: "13" } });
  });

  test("the project's own column moves it up to the project", () => {
    expect(
      planDrop({
        task: task("1", "14"),
        from: column("11"),
        to: column("10"),
        targetOrder: ["1"],
        order: ["1"],
        manual: false,
        projectOf: () => "14",
      }),
    ).toEqual({ move: { projectId: "10" } });
  });

  test("a grandchild's task dropped back in its own column stays where it is", () => {
    expect(
      planDrop({
        task: task("1", "14"),
        from: null,
        to: column("11"),
        targetOrder: ["1"],
        order: ["1"],
        manual: false,
        projectOf: () => "14",
      }),
    ).toBeNull();
  });

  test("the card shows in the column it was dropped in before the answer", () => {
    const moved = applyDropToTask(task("1", "12"), column("13"), column("12"));
    expect(moved.projectId).toBe("13");
    expect(moved.project.title).toBe("Edição");
  });
});

describe("the subprojects switch", () => {
  test("is off unless the URL says sub=1, and writing it off removes it", () => {
    expect(readSubprojects(new URLSearchParams(""))).toBe(false);
    expect(readSubprojects(new URLSearchParams("sub=1"))).toBe(true);
    expect(readSubprojects(new URLSearchParams("sub=yes"))).toBe(false);
    const on = writeSubprojects(new URLSearchParams("layout=kanban"), true);
    expect(on.toString()).toBe("layout=kanban&sub=1");
    expect(writeSubprojects(on, false).toString()).toBe("layout=kanban");
  });

  test("a saved filter over a project and its subprojects names that project", () => {
    expect(subprojectRootOf(subtreeFilter("10"))).toBe("10");
    expect(
      subprojectRootOf({
        and: [subtreeFilter("10"), openFilter(), mineFilter()],
      }),
    ).toBe("10");
    expect(subprojectRootOf(projectFilter("10"))).toBeNull();
    expect(subprojectRootOf(null)).toBeNull();
    expect(
      subprojectRootOf({ or: [subtreeFilter("10"), subtreeFilter("20")] }),
    ).toBeNull();
    expect(
      subprojectRootOf({ and: [subtreeFilter("10"), subtreeFilter("20")] }),
    ).toBeNull();
  });
});
