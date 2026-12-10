// NOTE: fazer-ai/projects#581. The one order of a project tree, the sidebar's: the personal project
// first, then each project followed by its whole subtree, depth first. Siblings go by their manual
// order (`sortOrder`), and a tie keeps the order they came in, which is the title and then the id
// when the list is the tree's answer. A project whose parent is not in the list (hidden from the
// reader, or archived while archived projects are left out) is placed as a root, in its own order
// among the roots.

export interface TreeOrderNode<K> {
  id: K;
  parentId: K | null;
  kind: string;
  sortOrder: number;
}

export interface TreeOrderItem<N> {
  node: N;
  depth: number;
  // The ancestors in the list, root first.
  ancestors: N[];
}

export function treeOrder<K, N extends TreeOrderNode<K>>(
  nodes: readonly N[],
): TreeOrderItem<N>[] {
  const key = (id: K) => String(id);
  const known = new Set(nodes.map((node) => key(node.id)));
  const childrenOf = new Map<string, N[]>();
  const personal: N[] = [];
  const roots: N[] = [];
  for (const node of nodes) {
    if (node.parentId !== null && known.has(key(node.parentId))) {
      const siblings = childrenOf.get(key(node.parentId)) ?? [];
      siblings.push(node);
      childrenOf.set(key(node.parentId), siblings);
    } else if (node.kind === "PERSONAL") {
      personal.push(node);
    } else {
      roots.push(node);
    }
  }
  const bySortOrder = (a: N, b: N) => a.sortOrder - b.sortOrder;
  personal.sort(bySortOrder);
  roots.sort(bySortOrder);
  for (const siblings of childrenOf.values()) siblings.sort(bySortOrder);
  const out: TreeOrderItem<N>[] = [];
  // NOTE: iterative, so a deep tree cannot overflow the stack. A cycle in the data (which the
  // server's tree lock never lets happen) has no root to be reached from: `seen` keeps it from
  // looping and the sweep after the walk lists it at the root rather than dropping it.
  const seen = new Set<string>();
  const stack: TreeOrderItem<N>[] = [];
  const walkFrom = (starts: readonly N[]) => {
    for (let i = starts.length - 1; i >= 0; i--) {
      stack.push({ node: starts[i] as N, depth: 0, ancestors: [] });
    }
    walk();
  };
  const walk = () => {
    while (stack.length > 0) {
      const item = stack.pop() as TreeOrderItem<N>;
      const id = key(item.node.id);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(item);
      const children = childrenOf.get(id) ?? [];
      const ancestors = [...item.ancestors, item.node];
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({
          node: children[i] as N,
          depth: item.depth + 1,
          ancestors,
        });
      }
    }
  };
  walkFrom([...personal, ...roots]);
  for (const node of nodes) {
    if (!seen.has(key(node.id))) walkFrom([node]);
  }
  return out;
}
