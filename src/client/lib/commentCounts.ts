// NOTE: fazer-ai/projects#313. A comment written on a task (here or anywhere else) changes the
// `commentsCount` every row of that task shows, but rereading every view for it cost a full round
// (the task searches, the project tree, the counters). Instead the tab reads that one task (the open
// panel's read of it, or one `GET /tasks/:id`) and the count it brings is laid over every row of
// the task whose own data came from a read that started before it.
//
// Each count travels with when the read that brought it started (`tick()` in `taskParts.ts`), and so
// does what a list of rows shows (`RowsReadAt`, the start of the read whose answer is on screen):
// a row shows the laid-over count only when that count was read after its own data, so a reread of
// the list that failed or was discarded never brings an older count back, and neither does a read
// of the task answered after a newer reread of the list (Codex r3 on #331). Of two reads of the task
// answered out of order, the one that started last is kept. The count is not in the `comments`
// event: two comments committing together can each count before the other's commit, while a read
// of the task after the event sees both.

import { createContext, useContext, useSyncExternalStore } from "react";

interface Counted {
  count: number;
  readAt: number;
}

const counted = new Map<string, Counted>();
const listeners = new Map<string, Set<() => void>>();

export function offerCommentsCount(
  taskId: string,
  count: number,
  readAt: number,
): void {
  const current = counted.get(taskId);
  if (current && current.readAt > readAt) return;
  counted.set(taskId, { count, readAt });
  for (const listener of listeners.get(taskId) ?? []) listener();
}

// NOTE: when the read whose answer a list of rows shows started; a row outside any (a row kept from
// the write cache, a test) has no read to weigh, and takes any laid-over count.
const RowsReadAtContext = createContext(Number.NEGATIVE_INFINITY);
export const RowsReadAt = RowsReadAtContext.Provider;

// NOTE: the count a row of this task shows: the one laid over it when read after the row's own data,
// or its own.
export function useCommentsCount(taskId: string, read: number): number {
  const rowsReadAt = useContext(RowsReadAtContext);
  const over = useSyncExternalStore(
    (onChange) => {
      const set = listeners.get(taskId) ?? new Set();
      listeners.set(taskId, set);
      set.add(onChange);
      return () => {
        set.delete(onChange);
        if (set.size === 0) listeners.delete(taskId);
      };
    },
    () => counted.get(taskId),
    () => undefined,
  );
  return over && over.readAt > rowsReadAt ? over.count : read;
}

export function resetCommentCountsForTests(): void {
  counted.clear();
}
