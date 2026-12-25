import type { LinkKind, TaskLink } from "@/client/lib/tasks";

// NOTE: a kind as the OTHER task of the link reads it: what `from` is to `to` seen from `to`.
// Exhaustive, so a kind the API learns fails `tsc` here until it has its inverse. Apart from
// `tasks.ts`, which imports the offline queue, for the queue to read it too.
export const LINK_KIND_FROM_OTHER_SIDE: Record<LinkKind, LinkKind> = {
  RELATED: "RELATED",
  BLOCKS: "BLOCKED_BY",
  BLOCKED_BY: "BLOCKS",
  SUBTASK_OF: "PARENT_OF",
  PARENT_OF: "SUBTASK_OF",
  PRECEDES: "FOLLOWS",
  FOLLOWS: "PRECEDES",
  DUPLICATE_OF: "DUPLICATED_BY",
  DUPLICATED_BY: "DUPLICATE_OF",
  COPIED_FROM: "COPIED_TO",
  COPIED_TO: "COPIED_FROM",
  REFERENCES: "REFERENCED_BY",
  REFERENCED_BY: "REFERENCES",
};

export interface LinkedTaskAnswer {
  id: string;
  title: string;
  projectId: string;
  doneAt: string | null;
  links: TaskLink[];
}

// NOTE: fazer-ai/projects#1362. The links a task the server answered has with `taskId`, each as
// `taskId`'s own list shows it.
function linksSeenFrom(taskId: string, answered: LinkedTaskAnswer): TaskLink[] {
  const { id, title, projectId, doneAt } = answered;
  return answered.links
    .filter((link) => link.task.id === taskId)
    .map((link) => ({
      id: link.id,
      kind: LINK_KIND_FROM_OTHER_SIDE[link.kind],
      direction: link.direction === "out" ? "in" : "out",
      task: { id, title, projectId, doneAt },
      createdAt: link.createdAt,
    }));
}

// NOTE: `taskId`'s list with what the server answered about one of the tasks in it: its row as it is
// now, or a new one at the end, the order the API lists them in. The same list when it says nothing
// new.
export function withAnsweredTask(
  list: TaskLink[],
  taskId: string,
  answered: LinkedTaskAnswer,
): TaskLink[] {
  const seen = linksSeenFrom(taskId, answered);
  const known = new Set(list.map((link) => link.id));
  const fresh = seen.filter((link) => !known.has(link.id));
  const { id, title, projectId, doneAt } = answered;
  const changed = list.some(
    ({ task }) =>
      task.id === id &&
      (task.title !== title ||
        task.projectId !== projectId ||
        task.doneAt !== doneAt),
  );
  if (!changed && fresh.length === 0) return list;
  return [
    ...list.map((link) =>
      link.task.id === id
        ? { ...link, task: { ...link.task, title, projectId, doneAt } }
        : link,
    ),
    ...fresh,
  ];
}
