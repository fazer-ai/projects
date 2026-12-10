import { beforeEach, describe, expect, test } from "bun:test";
import {
  accessMarker,
  accessSourceTitle,
  buildProjectForest,
  childCount,
  isDeletable,
  isProjectId,
  moveAccessChange,
  orderedProjects,
  type ProjectNode,
  projectPathPrefix,
  projectTargets,
  rankProjects,
  readCollapsedProjects,
  readShowArchived,
  selfAndDescendantIds,
  writeCollapsedProjects,
  writeShowArchived,
} from "@/client/lib/projects";

function node(
  id: string,
  parentId: string | null,
  extra: Partial<ProjectNode> = {},
): ProjectNode {
  return {
    id,
    title: `P${id}`,
    kind: "STANDARD",
    parentId,
    color: null,
    icon: { kind: "color" },
    workflowId: "1",
    isPrivate: false,
    access:
      parentId === null
        ? extra.isPrivate
          ? "PRIVATE"
          : "PUBLIC"
        : extra.isPrivate
          ? "RESTRICTED"
          : "INHERIT",
    parentVisibility: parentId === null ? null : "public",
    accessFromId: null,
    visibility: extra.isPrivate ? "members" : "public",
    archivedAt: null,
    mergedIntoId: null,
    merged: false,
    sortOrder: 1024,
    openCount: 0,
    hasClosedTasks: false,
    memberIds: [],
    canManage: true,
    ...extra,
  };
}

const INBOX = node("1", null, { kind: "PERSONAL", title: "Inbox" });

describe("buildProjectForest", () => {
  test("separates the Inbox and nests children under their parents, in API order", () => {
    const forest = buildProjectForest([
      INBOX,
      node("2", null),
      node("3", null),
      node("4", "2"),
      node("5", "2"),
      node("6", "4"),
    ]);
    expect(forest.inbox?.id).toBe("1");
    expect(forest.roots.map((item) => item.node.id)).toEqual(["2", "3"]);
    const [first] = forest.roots;
    expect(first?.children.map((item) => item.node.id)).toEqual(["4", "5"]);
    expect(first?.children[0]?.children[0]?.node.id).toBe("6");
    expect(first?.children[0]?.children[0]?.depth).toBe(2);
  });

  test("puts a node whose parent was not received at the root, so the parent never shows", () => {
    const forest = buildProjectForest([node("2", null), node("7", "99")]);
    expect(forest.roots.map((item) => item.node.id)).toEqual(["2", "7"]);
    expect(forest.roots[1]?.depth).toBe(0);
  });

  test("leaves merged projects out even when they come with the archived ones", () => {
    const forest = buildProjectForest([
      node("2", null),
      node("3", null, { archivedAt: "2026-09-01T00:00:00.000Z" }),
      node("4", null, {
        archivedAt: "2026-09-01T00:00:00.000Z",
        mergedIntoId: "2",
        merged: true,
      }),
    ]);
    expect(forest.roots.map((item) => item.node.id)).toEqual(["2", "3"]);
  });

  test("has no Inbox when the caller has none (an agent)", () => {
    expect(buildProjectForest([node("2", null)]).inbox).toBeNull();
  });
});

describe("selfAndDescendantIds", () => {
  test("walks every level below the project, and nothing beside it", () => {
    const nodes = [
      node("2", null),
      node("3", "2"),
      node("4", "3"),
      node("5", "4"),
      node("6", null),
      node("7", "6"),
    ];
    expect([...selfAndDescendantIds(nodes, "3")].sort()).toEqual([
      "3",
      "4",
      "5",
    ]);
  });
});

describe("projectTargets", () => {
  const nodes = [
    INBOX,
    node("2", null),
    node("3", "2"),
    node("4", "3"),
    node("5", null),
  ];

  test("move: blocks the project itself, its descendants and where it already is", () => {
    const source = nodes[2] as ProjectNode;
    const targets = projectTargets(nodes, source, "move");
    expect(
      targets.map((target) => [target.item.node.id, target.blocked]),
    ).toEqual([
      ["2", "currentParent"],
      ["3", "self"],
      ["4", "descendant"],
      ["5", null],
    ]);
  });

  test("merge: the current parent is a valid target, and the Inbox is never listed", () => {
    const source = nodes[2] as ProjectNode;
    const targets = projectTargets(nodes, source, "merge");
    expect(targets.find((target) => target.item.node.id === "2")?.blocked).toBe(
      null,
    );
    expect(targets.some((target) => target.item.node.id === "1")).toBe(false);
  });
});

describe("the pickers' order and search (fazer-ai/projects#581)", () => {
  // NOTE: in the tree's old answer, roots first and then the children grouped by parent.
  const nodes = [
    INBOX,
    node("2", null, { title: "Clientes", sortOrder: 1024 }),
    node("5", null, { title: "Conteúdo", sortOrder: 2048 }),
    node("3", "2", { title: "Acme Máquinas", sortOrder: 2048 }),
    node("4", "2", { title: "Padaria Fictícia", sortOrder: 1024 }),
    node("6", "5", { title: "YouTube", sortOrder: 1024 }),
    node("7", "6", { title: "Máquinas de edição", sortOrder: 1024 }),
  ];

  test("each project with its depth and the titles above it, in the sidebar's order", () => {
    expect(
      orderedProjects(nodes).map((item) => [
        item.node.id,
        item.depth,
        item.path,
      ]),
    ).toEqual([
      ["1", 0, []],
      ["2", 0, []],
      ["4", 1, ["Clientes"]],
      ["3", 1, ["Clientes"]],
      ["5", 0, []],
      ["6", 1, ["Conteúdo"]],
      ["7", 2, ["Conteúdo", "YouTube"]],
    ]);
  });

  test("the move picker lists each parent followed by its children, whatever order the list came in", () => {
    const source = nodes[6] as ProjectNode;
    expect(
      projectTargets(nodes, source, "move").map((t) => t.item.node.id),
    ).toEqual(["2", "4", "3", "5", "6", "7"]);
  });

  test("a search ranks a name that starts with it before one that contains it, folding accents, every word", () => {
    const items = orderedProjects(nodes);
    const title = (item: (typeof items)[number]) => item.node.title;
    expect(rankProjects(items, "maquinas", title).map(title)).toEqual([
      "Máquinas de edição",
      "Acme Máquinas",
    ]);
    expect(rankProjects(items, "  Acme   maq ", title).map(title)).toEqual([
      "Acme Máquinas",
    ]);
    expect(rankProjects(items, "de maq", title).map(title)).toEqual([
      "Máquinas de edição",
    ]);
    expect(rankProjects(items, "   ", title)).toHaveLength(items.length);
  });

  test("runs of spaces in the query still read as one, for the starts-with group too", () => {
    const items = [{ title: "Novo Acme Máquinas" }, { title: "Acme Máquinas" }];
    const title = (item: { title: string }) => item.title;
    expect(rankProjects(items, "acme   maq", title).map(title)).toEqual([
      "Acme Máquinas",
      "Novo Acme Máquinas",
    ]);
  });

  test("an exact id comes first where the picker takes one, and only there", () => {
    const items = [
      { id: "12", title: "Financeiro" },
      { id: "3", title: "Projeto 12" },
      { id: "4", title: "12 meses" },
    ];
    const title = (item: { title: string }) => item.title;
    expect(
      rankProjects(items, "12", title, (item) => item.id).map((i) => i.id),
    ).toEqual(["12", "4", "3"]);
    expect(rankProjects(items, "12", title).map((i) => i.id)).toEqual([
      "4",
      "3",
    ]);
  });

  test("the path of a hit reads root first, ending where the name goes", () => {
    expect(projectPathPrefix(["Conteúdo", "YouTube"])).toBe(
      "Conteúdo › YouTube › ",
    );
    expect(projectPathPrefix([])).toBe("");
  });
});

describe("isDeletable", () => {
  test("only an empty project: no open task and no sub-project", () => {
    const parent = node("2", null);
    const child = node("3", "2");
    const busy = node("4", null, { openCount: 2 });
    const nodes = [INBOX, parent, child, busy];
    expect(isDeletable(nodes, parent)).toBe(false);
    expect(isDeletable(nodes, child)).toBe(true);
    expect(isDeletable(nodes, busy)).toBe(false);
    expect(isDeletable(nodes, INBOX)).toBe(false);
  });

  test("a project with only completed or cancelled tasks is not deletable", () => {
    const closedOnly = node("5", null, { openCount: 0, hasClosedTasks: true });
    expect(isDeletable([closedOnly], closedOnly)).toBe(false);
  });

  test("a merged child does not count as a sub-project", () => {
    const parent = node("2", null);
    const merged = node("3", "2", { mergedIntoId: "5", merged: true });
    expect(childCount([parent, merged], "2")).toBe(0);
    expect(isDeletable([parent, merged], parent)).toBe(true);
  });

  // NOTE: fazer-ai/projects#371: merged into a project the reader cannot see, the target is null
  // and the project is merged all the same.
  test("a project merged into one the reader cannot see is still merged", () => {
    const parent = node("2", null);
    const merged = node("3", "2", { mergedIntoId: null, merged: true });
    expect(childCount([parent, merged], "2")).toBe(0);
    expect(buildProjectForest([parent, merged]).roots[0]?.children).toEqual([]);
  });
});

describe("isProjectId", () => {
  test("accepts what parseId accepts, and nothing else", () => {
    expect(isProjectId("12")).toBe(true);
    expect(isProjectId(undefined)).toBe(false);
    expect(isProjectId("0")).toBe(false);
    expect(isProjectId("abc")).toBe(false);
    expect(isProjectId("9223372036854775808")).toBe(false);
  });
});

describe("tree preferences in localStorage", () => {
  beforeEach(() => localStorage.clear());

  test("collapsed ids round-trip, and a corrupted value reads as none", () => {
    writeCollapsedProjects(new Set(["2", "3"]));
    expect([...readCollapsedProjects()].sort()).toEqual(["2", "3"]);
    localStorage.setItem("@app:project-tree-collapsed", "{not json");
    expect(readCollapsedProjects().size).toBe(0);
    localStorage.setItem("@app:project-tree-collapsed", '[1, "4"]');
    expect([...readCollapsedProjects()]).toEqual(["4"]);
  });

  test("show archived defaults to off", () => {
    expect(readShowArchived()).toBe(false);
    writeShowArchived(true);
    expect(readShowArchived()).toBe(true);
  });
});

describe("access inheritance (#204)", () => {
  test("a move changes access when the branch that decides it changes, including between two members-only branches", () => {
    const open = node("1", null, { visibility: "public" });
    const closed = node("2", null, { isPrivate: true, visibility: "members" });
    const other = node("5", null, { isPrivate: true, visibility: "members" });
    const inside = node("6", "2", {
      visibility: "members",
      parentVisibility: "members",
    });
    const inheriting = node("3", "1");
    const underClosed = node("7", "2", {
      visibility: "members",
      parentVisibility: "members",
    });
    const restricted = node("4", "1", {
      isPrivate: true,
      visibility: "members",
    });
    const orphan = node("8", "99", {
      visibility: "members",
      parentVisibility: "members",
    });
    const nodes = [
      open,
      closed,
      other,
      inside,
      inheriting,
      underClosed,
      restricted,
      orphan,
    ];
    expect(moveAccessChange(nodes, inheriting, closed)).toBe("closes");
    expect(moveAccessChange(nodes, inheriting, open)).toBeNull();
    expect(moveAccessChange(nodes, inheriting, null)).toBeNull();
    expect(moveAccessChange(nodes, underClosed, null)).toBe("opens");
    expect(moveAccessChange(nodes, underClosed, other)).toBe("changes");
    // NOTE: same private branch, another parent: the parent's own people change, so it asks.
    expect(moveAccessChange(nodes, underClosed, inside)).toBe("changes");
    expect(moveAccessChange(nodes, underClosed, closed)).toBeNull();
    // NOTE: the tree as it is now wins over the snapshot the picker opened with.
    const stale = { ...restricted, isPrivate: true };
    const lifted = {
      ...restricted,
      isPrivate: false,
      visibility: "members" as const,
    };
    expect(
      moveAccessChange(
        nodes.map((n) => (n.id === lifted.id ? lifted : n)),
        stale,
        null,
      ),
    ).toBe("opens");
    expect(moveAccessChange(nodes, restricted, closed)).toBeNull();
    expect(moveAccessChange(nodes, orphan, inside)).toBe("changes");
  });

  // NOTE: fazer-ai/projects#264. A sub-project under a parent the reader cannot see comes with
  // `parentId: null`; moving it to the root still takes it out of its branch.
  test("a sub-project whose parent the reader cannot see is not already at the root", () => {
    const hidden = node("9", null, {
      access: "INHERIT",
      visibility: "members",
      parentVisibility: "members",
    });
    const root = node("10", null, { visibility: "public" });
    expect(moveAccessChange([hidden, root], hidden, null)).toBe("opens");
    expect(moveAccessChange([hidden, root], root, null)).toBeNull();
  });
});

describe("accessMarker and accessSourceTitle (#204)", () => {
  test("a private root and a restricted child carry their own marks, an inheriting child closed by its branch a third, a public project none", () => {
    const root = node("2", null, { isPrivate: true, visibility: "members" });
    const restricted = node("3", "2", {
      isPrivate: true,
      visibility: "members",
    });
    const inherited = node("4", "2", {
      visibility: "members",
      accessFromId: "2",
    });
    const open = node("5", null);
    const openChild = node("6", "5");
    expect(accessMarker(root)).toBe("private");
    expect(accessMarker(restricted)).toBe("restricted");
    expect(accessMarker(inherited)).toBe("inherited");
    expect(accessMarker(open)).toBeNull();
    expect(accessMarker(openChild)).toBeNull();

    const nodes = [root, restricted, inherited, open, openChild];
    expect(accessSourceTitle(nodes, inherited)).toBe("P2");
    expect(accessSourceTitle(nodes, root)).toBeNull();
    expect(
      accessSourceTitle(nodes, node("7", "9", { accessFromId: "9" })),
    ).toBeNull();
  });
});
