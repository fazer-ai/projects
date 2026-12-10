import { describe, expect, test } from "bun:test";
import { treeOrder } from "@/shared/project-tree-order";

interface Node {
  id: string;
  parentId: string | null;
  kind: string;
  sortOrder: number;
}

const node = (
  id: string,
  parentId: string | null,
  sortOrder: number,
  kind = "STANDARD",
): Node => ({ id, parentId, kind, sortOrder });

const order = (nodes: Node[]) =>
  treeOrder(nodes).map(
    (item) =>
      `${item.node.id}@${item.depth}:${item.ancestors.map((a) => a.id).join("/")}`,
  );

describe("treeOrder (fazer-ai/projects#581)", () => {
  test("each project right before its subtree, the personal project first, siblings by sortOrder", () => {
    // NOTE: the tree's old answer, roots first and then children grouped by the parent's id.
    const nodes = [
      node("2", null, 2048),
      node("1", null, 0, "PERSONAL"),
      node("3", null, 1024),
      node("20", "2", 2048),
      node("21", "2", 1024),
      node("30", "3", 1024),
      node("210", "21", 1024),
    ];
    expect(order(nodes)).toEqual([
      "1@0:",
      "3@0:",
      "30@1:3",
      "2@0:",
      "21@1:2",
      "210@2:2/21",
      "20@1:2",
    ]);
  });

  test("a tie in sortOrder keeps the order the list came in", () => {
    expect(
      order([node("9", null, 1024), node("4", null, 1024), node("5", null, 0)]),
    ).toEqual(["5@0:", "9@0:", "4@0:"]);
  });

  test("a project whose parent is not in the list is a root, in its own order among the roots", () => {
    expect(
      order([node("2", null, 2048), node("7", "99", 1024), node("8", "2", 1)]),
    ).toEqual(["7@0:", "2@0:", "8@1:2"]);
  });

  test("bigint ids, as the server reads them, work the same", () => {
    const rows = [
      { id: 2n, parentId: null, kind: "STANDARD", sortOrder: 2 },
      { id: 1n, parentId: null, kind: "STANDARD", sortOrder: 1 },
      { id: 3n, parentId: 1n, kind: "STANDARD", sortOrder: 1 },
    ];
    expect(treeOrder(rows).map((item) => item.node.id)).toEqual([1n, 3n, 2n]);
  });

  test("a cycle in the data is listed, not dropped", () => {
    const listed = order([
      node("1", null, 1),
      node("5", "6", 1),
      node("6", "5", 2),
    ]).map((entry) => entry.split("@")[0]);
    expect(listed.sort()).toEqual(["1", "5", "6"]);
  });
});
