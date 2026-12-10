import { describe, expect, test } from "bun:test";
import {
  filterProjectOptions,
  projectOptions,
} from "@/client/components/tasks/MoveTaskDialog";
import type { ProjectNode } from "@/client/lib/tasks";

function node(overrides: Partial<ProjectNode>): ProjectNode {
  return {
    id: "1",
    title: "Projeto",
    kind: "STANDARD",
    parentId: null,
    sortOrder: 0,
    archivedAt: null,
    mergedIntoId: null,
    merged: false,
    ...overrides,
  } as ProjectNode;
}

const TREE = [
  node({ id: "20", title: "Operação", sortOrder: 1 }),
  node({ id: "21", title: "Deploys", parentId: "20", sortOrder: 0 }),
  node({ id: "10", title: "Inbox", kind: "PERSONAL", sortOrder: 9 }),
  node({ id: "30", title: "Velho", sortOrder: 2, archivedAt: "2026-09-01" }),
  node({ id: "31", title: "Filho do velho", parentId: "30", sortOrder: 0 }),
  node({
    id: "40",
    title: "Duplicado",
    sortOrder: 3,
    mergedIntoId: "20",
    merged: true,
  }),
  // NOTE: fazer-ai/projects#371: merged into a project this reader cannot see, so no target.
  node({
    id: "41",
    title: "Fundido",
    sortOrder: 4,
    mergedIntoId: null,
    merged: true,
  }),
];

describe("the projects a task can move to", () => {
  test("the Inbox first, then by order, each parent followed by its children; archived and merged ones left out", () => {
    const options = projectOptions(TREE);
    expect(options.map((o) => [o.title, o.depth, o.path])).toEqual([
      ["Inbox", 0, []],
      // NOTE: its parent cannot receive a task, but it can: it moves up to the top level, in its
      // own order among the others there.
      ["Filho do velho", 0, []],
      ["Operação", 0, []],
      ["Deploys", 1, ["Operação"]],
    ]);
    expect(options[0]?.inbox).toBe(true);
    expect(options.slice(1).every((o) => !o.inbox)).toBe(true);
  });

  test("the search ignores case and accents; a blank one lists everything", () => {
    const options = projectOptions(TREE);
    expect(
      filterProjectOptions(options, "  OPERACAO ").map((o) => o.title),
    ).toEqual(["Operação"]);
    expect(filterProjectOptions(options, "dep").map((o) => o.title)).toEqual([
      "Deploys",
    ]);
    expect(filterProjectOptions(options, "   ")).toHaveLength(4);
  });

  // NOTE: fazer-ai/projects#581. A filter used to keep the tree's order whatever matched.
  test("the search puts a name that starts with the query before one that only contains it", () => {
    const options = projectOptions([
      node({ id: "1", title: "Clientes antigos", sortOrder: 1 }),
      node({ id: "2", title: "Novos clientes", sortOrder: 0 }),
      node({ id: "3", title: "Clientela", parentId: "2", sortOrder: 0 }),
    ]);
    expect(filterProjectOptions(options, "cliente").map((o) => o.id)).toEqual([
      "3",
      "1",
      "2",
    ]);
  });
});
