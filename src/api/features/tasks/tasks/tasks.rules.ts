// NOTE: The pure half of the task rules: set arithmetic for assignees and labels, and the ordering
// plan of a reorder. Nothing here touches the database, so each rule is testable on its own.

export const TASK_SORT_STEP = 1024;

// NOTE: PostgreSQL's `integer` ceiling, which `sortOrder` is bound by. Appending past it would be a
// 500, so a plan that would cross it renumbers the project instead.
export const TASK_SORT_ORDER_MAX = 2_147_483_647;

export class IdSetConflictError extends Error {
  constructor(readonly set: "assignees" | "labels") {
    super(
      `${set}: a replacement cannot be combined with additive edits, and an id cannot be both added and removed`,
    );
    this.name = "IdSetConflictError";
  }
}

export interface IdSetChange {
  next: bigint[];
  added: bigint[];
  removed: bigint[];
}

// NOTE: The PATCH semantics of a set. Omitted is untouched; `replace` is the whole new set; `add`
// and `remove` edit what is there and may come together. A replacement next to an edit has no
// single reading, and neither has one id both added and removed, so both are refused rather than
// guessed, even when the edit is an empty list: the caller wrote two styles into one body.
export function resolveIdSet(input: {
  current: readonly bigint[];
  replace?: readonly bigint[];
  add?: readonly bigint[];
  remove?: readonly bigint[];
  set?: IdSetConflictError["set"];
}): IdSetChange {
  const set = input.set ?? "assignees";
  if (
    input.replace !== undefined &&
    (input.add !== undefined || input.remove !== undefined)
  ) {
    throw new IdSetConflictError(set);
  }
  const adding = input.add ?? [];
  const removing = input.remove ?? [];
  if (adding.some((id) => removing.includes(id))) {
    throw new IdSetConflictError(set);
  }
  const current = new Set(input.current);
  const next = new Set(input.replace ?? input.current);
  for (const id of adding) next.add(id);
  for (const id of removing) next.delete(id);
  const sorted = [...next].sort(compareIds);
  return {
    next: sorted,
    added: sorted.filter((id) => !current.has(id)),
    removed: [...current].filter((id) => !next.has(id)).sort(compareIds),
  };
}

export function compareIds(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface OrderedTask {
  id: bigint;
  sortOrder: number;
}

export interface ReorderPlan {
  order: bigint[];
  writes: OrderedTask[];
  reindexed: boolean;
}

// NOTE: The order the list shows: `sortOrder`, then id, so a tie is broken the same way everywhere.
export function sortTasks<T extends OrderedTask>(tasks: readonly T[]): T[] {
  return [...tasks].sort(
    (a, b) => a.sortOrder - b.sortOrder || compareIds(a.id, b.id),
  );
}

// NOTE: `ids` (the tasks of ONE project, in the order the caller wants them) become a contiguous
// block placed where the first of them sits today; every other task keeps its place. Only the block
// is written when the gap between its two neighbours leaves at least 2 between consecutive values
// (the space below the first task counts down to zero, so sortOrder stays positive). When it does
// not, the whole project is reindexed in steps of 1024, in the final order, and only the rows whose
// value actually changes are written.
export function planReorder(
  tasks: readonly OrderedTask[],
  ids: readonly bigint[],
): ReorderPlan {
  const ordered = sortTasks(tasks).map((task) => task.id);
  const listed = new Set(ids);
  const current = new Map(tasks.map((task) => [task.id, task.sortOrder]));
  const anchor = ordered.findIndex((id) => listed.has(id));
  const rest = ordered.filter((id) => !listed.has(id));
  const order = [...rest.slice(0, anchor), ...ids, ...rest.slice(anchor)];
  if (order.every((id, index) => id === ordered[index])) {
    return { order, writes: [], reindexed: false };
  }

  const prevId = anchor > 0 ? rest[anchor - 1] : undefined;
  const nextId = rest[anchor];
  const prev = prevId === undefined ? 0 : (current.get(prevId) ?? 0);
  const values: number[] = [];
  let reindexed = false;
  if (nextId === undefined) {
    ids.forEach((_id, index) => {
      values.push(prev + TASK_SORT_STEP * (index + 1));
    });
  } else {
    const next = current.get(nextId) ?? 0;
    const step = Math.min(
      TASK_SORT_STEP,
      Math.floor((next - prev) / (ids.length + 1)),
    );
    if (step < 2) {
      reindexed = true;
    } else {
      ids.forEach((_id, index) => {
        values.push(prev + step * (index + 1));
      });
    }
  }

  if (values.some((value) => value > TASK_SORT_ORDER_MAX)) reindexed = true;
  const planned = reindexed
    ? order.map((id, index) => ({
        id,
        sortOrder: TASK_SORT_STEP * (index + 1),
      }))
    : ids.map((id, index) => ({ id, sortOrder: values[index] as number }));
  return {
    order,
    writes: planned.filter((w) => current.get(w.id) !== w.sortOrder),
    reindexed,
  };
}
