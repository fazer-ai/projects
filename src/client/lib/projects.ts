import type { api } from "@/client/lib/api";
import { parseId } from "@/shared/ids";
import { treeOrder } from "@/shared/project-tree-order";

type TreeResponse = Awaited<
  ReturnType<typeof api.api.v1.projects.tree.get>
>["data"];
type DetailResponse = Awaited<
  ReturnType<ReturnType<typeof api.api.v1.projects>["get"]>
>["data"];

export type ProjectTreeNode = Extract<
  NonNullable<TreeResponse>,
  { data: unknown }
>["data"][number];
// NOTE: a project as every screen reads it, the detail included. Only the tree's answer adds
// `subtreeOpenCount` (fazer-ai/projects#227): a sum over the answer, which a detail does not have.
export type ProjectNode = Omit<ProjectTreeNode, "subtreeOpenCount">;
export type ProjectDetail = Extract<
  NonNullable<DetailResponse>,
  { path: unknown }
>;

// NOTE: generic over the node so a forest built from the tree's own answer keeps
// `subtreeOpenCount`, and one built from plain nodes (a picker's) does not ask for it.
export interface ProjectTreeItem<N extends ProjectNode = ProjectTreeNode> {
  node: N;
  depth: number;
  children: ProjectTreeItem<N>[];
}

export interface ProjectForest<N extends ProjectNode = ProjectTreeNode> {
  inbox: N | null;
  roots: ProjectTreeItem<N>[];
}

export function isInbox(node: Pick<ProjectNode, "kind">): boolean {
  return node.kind === "PERSONAL";
}

// NOTE: A merged project is a redirect, not a place: it stays out of the tree even when archived
// projects are shown, and its link keeps working through the redirect on the project page.
// NOTE: `merged`, not `mergedIntoId`: the target is null for a reader who cannot see it
// (fazer-ai/projects#371), and the project is merged all the same.
export function isMerged(node: Pick<ProjectNode, "merged">): boolean {
  return node.merged;
}

// NOTE: fazer-ai/projects#581. What every project picker lists: the tree in the sidebar's order
// (`treeOrder`: the personal project first, each project followed by its subtree), each project
// with its depth and the titles of its ancestors, root first. `titleOf` is the title the reader sees
// (the personal project's is translated, `useProjectTitle`).
export interface OrderedProject<N> {
  node: N;
  depth: number;
  path: string[];
}

interface OrderableProject {
  id: string;
  parentId: string | null;
  kind: string;
  sortOrder: number;
  title: string;
}

export function orderedProjects<N extends OrderableProject>(
  nodes: readonly N[],
  titleOf: (node: N) => string = (node) => node.title,
): OrderedProject<N>[] {
  return treeOrder(nodes).map(({ node, depth, ancestors }) => ({
    node,
    depth,
    path: ancestors.map(titleOf),
  }));
}

export function foldTitle(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

// NOTE: a search hit says where it is, "Clientes › Acme Máquinas": the ancestors before the name.
export const PROJECT_PATH_SEPARATOR = " › ";

export function projectPathPrefix(path: readonly string[]): string {
  return path.map((title) => `${title}${PROJECT_PATH_SEPARATOR}`).join("");
}

// NOTE: fazer-ai/projects#581. A picker's search: every word of the query in the name, accents and
// case ignored; an exact id first (where the picker takes one), then the names that start with the
// query, then those that only contain it, each group in the order it came in (the tree's). A blank
// query keeps the whole list.
export function rankProjects<T>(
  items: readonly T[],
  query: string,
  titleOf: (item: T) => string,
  idOf?: (item: T) => string,
): T[] {
  const needle = foldTitle(query);
  if (needle === "") return [...items];
  const words = needle.split(" ");
  const exact = idOf
    ? items.find((item) => idOf(item) === query.trim())
    : undefined;
  const starts: T[] = [];
  const contains: T[] = [];
  for (const item of items) {
    if (item === exact) continue;
    const title = foldTitle(titleOf(item));
    if (!words.every((word) => title.includes(word))) continue;
    (title.startsWith(needle) ? starts : contains).push(item);
  }
  return [...(exact === undefined ? [] : [exact]), ...starts, ...contains];
}

// NOTE: The API returns a flat list already in tree order (`treeOrder`, each project followed by its
// subtree, siblings by `sortOrder` and title), so this only nests it. A sub-project under a parent the
// caller cannot see comes with `parentId: null` (fazer-ai/projects#264), and one under an archived
// parent while archived projects are hidden names a parent the caller never received: both are
// shown at the root.
export function buildProjectForest<N extends ProjectNode>(
  nodes: readonly N[],
): ProjectForest<N> {
  const visible = nodes.filter((node) => !isMerged(node));
  const inbox = visible.find(isInbox) ?? null;
  const standard = visible.filter((node) => !isInbox(node));
  const known = new Set(standard.map((node) => node.id));
  const childrenOf = new Map<string, N[]>();
  const roots: N[] = [];
  for (const node of standard) {
    if (node.parentId !== null && known.has(node.parentId)) {
      const siblings = childrenOf.get(node.parentId) ?? [];
      siblings.push(node);
      childrenOf.set(node.parentId, siblings);
    } else {
      roots.push(node);
    }
  }
  const build = (node: N, depth: number): ProjectTreeItem<N> => ({
    node,
    depth,
    children: (childrenOf.get(node.id) ?? []).map((child) =>
      build(child, depth + 1),
    ),
  });
  return { inbox, roots: roots.map((node) => build(node, 0)) };
}

// NOTE: The project and every descendant the caller can see. A move or a merge into any of them
// would close a cycle; the server refuses it too (and also walks ancestors the caller cannot see),
// so this only keeps the picker from offering a choice that is bound to fail.
export function selfAndDescendantIds(
  nodes: readonly ProjectNode[],
  id: string,
): Set<string> {
  const childrenOf = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.parentId === null) continue;
    const siblings = childrenOf.get(node.parentId) ?? [];
    siblings.push(node.id);
    childrenOf.set(node.parentId, siblings);
  }
  const out = new Set<string>([id]);
  const queue = [id];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const child of childrenOf.get(current) ?? []) {
      if (out.has(child)) continue;
      out.add(child);
      queue.push(child);
    }
  }
  return out;
}

export type TargetBlock = "self" | "descendant" | "currentParent";

export interface ProjectTarget {
  item: OrderedProject<ProjectNode>;
  blocked: TargetBlock | null;
}

// NOTE: Every project in the tree, in tree order, with the reason it cannot receive `source`.
// Blocked rows stay in the list (disabled) so the shape of the tree is still readable; the Inbox
// is left out entirely because it never holds projects and is never a merge target.
export function projectTargets(
  nodes: readonly ProjectNode[],
  source: ProjectNode,
  mode: "move" | "merge",
): ProjectTarget[] {
  const cycle = selfAndDescendantIds(nodes, source.id);
  const places = nodes.filter((node) => !isMerged(node) && !isInbox(node));
  return orderedProjects(places).map((item) => {
    let blocked: TargetBlock | null = null;
    if (item.node.id === source.id) blocked = "self";
    else if (cycle.has(item.node.id)) blocked = "descendant";
    else if (mode === "move" && item.node.id === source.parentId)
      blocked = "currentParent";
    return { item, blocked };
  });
}

export function childCount(nodes: readonly ProjectNode[], id: string): number {
  return nodes.filter((node) => node.parentId === id && !isMerged(node)).length;
}

export type AccessMarker = "private" | "restricted" | "inherited";

// NOTE: Which mark a project carries next to its title (fazer-ai/projects#204): a PRIVATE root and
// a RESTRICTED child decide their own people and carry the lock; an INHERIT child that only its
// branch's people see carries a lighter mark of its own, since its access is set above it; a public
// project carries none.
export function accessMarker(
  node: Pick<ProjectNode, "access" | "visibility">,
): AccessMarker | null {
  if (node.access === "PRIVATE") return "private";
  if (node.access === "RESTRICTED") return "restricted";
  if (node.access === "INHERIT" && node.visibility === "members") {
    return "inherited";
  }
  return null;
}

// NOTE: The title of the ancestor an INHERIT project takes its access from, when the reader has it
// (`accessFromId` is already null for one they cannot see).
export function accessSourceTitle(
  nodes: readonly Pick<ProjectNode, "id" | "title">[],
  node: Pick<ProjectNode, "accessFromId">,
): string | null {
  if (node.accessFromId === null) return null;
  return nodes.find((other) => other.id === node.accessFromId)?.title ?? null;
}

export type MoveAccessChange = "opens" | "closes" | "changes";

// NOTE: How a move changes who sees `node` and the sub-projects that inherit from it, or null when it
// does not (fazer-ai/projects#204). A restricted or private project keeps its own people wherever it
// goes. An inheriting one is seen by the people of every project from its parent up to the nearest
// private one, so any new parent under a members-only chain changes that audience, even inside the
// same private branch (Codex r3 and r4 on #213); only a public chain on both sides, or the same
// parent, leaves it as it is. `node` and `target` are read from `nodes`, the tree as it is now, so a
// change made elsewhere since the picker opened is what counts.
export function moveAccessChange(
  nodes: readonly ProjectNode[],
  node: ProjectNode,
  target: ProjectNode | null,
): MoveAccessChange | null {
  const current = nodes.find((other) => other.id === node.id) ?? node;
  const landing =
    target === null
      ? null
      : (nodes.find((other) => other.id === target.id) ?? target);
  if (current.isPrivate) return null;
  // NOTE: the root is where a project already is only when it has no parent at all: one under a
  // parent this reader cannot see also comes with `parentId: null` (fazer-ai/projects#264).
  if (
    landing === null
      ? current.parentVisibility === null
      : landing.id === current.parentId
  ) {
    return null;
  }
  const before = current.visibility === "public";
  const after = landing === null || landing.visibility === "public";
  if (before && after) return null;
  if (after) return "opens";
  if (before) return "closes";
  return "changes";
}

// NOTE: "Empty" as far as the tree can tell: no sub-project, no open task and no closed task
// either, since `deleteAllFromProject` trashes open and done tasks alike. The server is the judge
// of the rest (a sub-project hidden from this caller, owner-only deletion) and its refusal reaches
// the user as a toast.
export function isDeletable(
  nodes: readonly ProjectNode[],
  node: ProjectNode,
): boolean {
  return (
    !isInbox(node) &&
    node.openCount === 0 &&
    !node.hasClosedTasks &&
    childCount(nodes, node.id) === 0
  );
}

export function isProjectId(raw: string | undefined): raw is string {
  return raw !== undefined && parseId(raw) !== null;
}

export function projectHref(id: string): string {
  return `/p/${id}`;
}

// NOTE: Stored values, not theme tokens: a project's color is data the API keeps as `#rrggbb`
// and every client (an agent, the importer) shares. They are mid-tone so the dot reads on both
// the light and the dark surfaces.
// t('projects.colors.red', 'Red')
// t('projects.colors.orange', 'Orange')
// t('projects.colors.amber', 'Amber')
// t('projects.colors.green', 'Green')
// t('projects.colors.emerald', 'Emerald')
// t('projects.colors.teal', 'Teal')
// t('projects.colors.blue', 'Blue')
// t('projects.colors.indigo', 'Indigo')
// t('projects.colors.violet', 'Violet')
// t('projects.colors.pink', 'Pink')
export const PROJECT_COLORS = [
  { value: "#ef4444", labelKey: "projects.colors.red" },
  { value: "#f97316", labelKey: "projects.colors.orange" },
  { value: "#f59e0b", labelKey: "projects.colors.amber" },
  { value: "#22c55e", labelKey: "projects.colors.green" },
  { value: "#10b981", labelKey: "projects.colors.emerald" },
  { value: "#14b8a6", labelKey: "projects.colors.teal" },
  { value: "#3b82f6", labelKey: "projects.colors.blue" },
  { value: "#6366f1", labelKey: "projects.colors.indigo" },
  { value: "#8b5cf6", labelKey: "projects.colors.violet" },
  { value: "#ec4899", labelKey: "projects.colors.pink" },
] as const;

const COLLAPSED_STORAGE_KEY = "@app:project-tree-collapsed";
const SHOW_ARCHIVED_STORAGE_KEY = "@app:project-tree-show-archived";

// NOTE: The COLLAPSED ids are stored, not the expanded ones, so a project created later shows its
// children by default.
export function readCollapsedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

export function writeCollapsedProjects(ids: ReadonlySet<string>): void {
  try {
    localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // NOTE: Ignore localStorage errors
  }
}

export function readShowArchived(): boolean {
  try {
    return localStorage.getItem(SHOW_ARCHIVED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function writeShowArchived(value: boolean): void {
  try {
    localStorage.setItem(SHOW_ARCHIVED_STORAGE_KEY, String(value));
  } catch {
    // NOTE: Ignore localStorage errors
  }
}
