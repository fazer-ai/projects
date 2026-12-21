import {
  createContext,
  type ReactNode,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { useModalController } from "@/client/components/Modal";
import {
  BulkMergeDialog,
  type BulkMergeTask,
  TaskSelectionBar,
} from "@/client/components/tasks/BulkMerge";
import { MoveTaskDialog } from "@/client/components/tasks/MoveTaskDialog";
import type { Task } from "@/client/lib/tasks";

// NOTE: carries no row state: a row on screen is its list's own last read, and a completed task,
// recurring or not, leaves with the reread that no longer lists it (fazer-ai/projects#547).
export interface TaskListState {
  openMove: (task: Task) => void;
}

const TaskListContext = createContext<TaskListState | null>(null);

// NOTE: fazer-ai/projects#1314. The list's selection, for the bulk merge: a store outside React's
// state, so a row subscribes to its own selected flag alone and a pick re-renders the row picked and
// the bar, never every row of the list (#102). Selecting starts from a row's menu.
export interface TaskSelection {
  subscribe: (listener: () => void) => () => void;
  version: () => number;
  active: () => boolean;
  has: (id: string) => boolean;
  selected: () => BulkMergeTask[];
  start: (task: BulkMergeTask) => void;
  toggle: (task: BulkMergeTask) => void;
  drop: (ids: readonly string[]) => void;
  clear: () => void;
}

export function createTaskSelection(): TaskSelection {
  let active = false;
  let picked = new Map<string, BulkMergeTask>();
  let version = 0;
  const listeners = new Set<() => void>();
  const changed = () => {
    version++;
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    version: () => version,
    active: () => active,
    has: (id) => picked.has(id),
    selected: () => [...picked.values()],
    start: (task) => {
      active = true;
      picked = new Map(picked).set(task.id, task);
      changed();
    },
    toggle: (task) => {
      const next = new Map(picked);
      if (next.has(task.id)) next.delete(task.id);
      else next.set(task.id, task);
      picked = next;
      changed();
    },
    drop: (ids) => {
      const next = new Map(picked);
      for (const id of ids) next.delete(id);
      picked = next;
      changed();
    },
    clear: () => {
      active = false;
      picked = new Map();
      changed();
    },
  };
}

const TaskSelectionContext = createContext<TaskSelection | null>(null);

export function TaskListProvider({ children }: { children: ReactNode }) {
  const move = useModalController<Task>();
  const bulkMerge = useModalController<BulkMergeTask[]>();
  const [selection] = useState(createTaskSelection);
  // NOTE: the same value across renders, since every row of the list reads it: a new one each time
  // the board rendered rendered every mounted row again with it (#102).
  const value = useMemo<TaskListState>(
    () => ({ openMove: move.open }),
    [move.open],
  );
  return (
    <TaskListContext.Provider value={value}>
      <TaskSelectionContext.Provider value={selection}>
        <TaskSelectionBar
          selection={selection}
          onMerge={(tasks) => bulkMerge.open(tasks)}
        />
        {children}
        <MoveTaskDialog modal={move} />
        <BulkMergeDialog modal={bulkMerge} selection={selection} />
      </TaskSelectionContext.Provider>
    </TaskListContext.Provider>
  );
}

// NOTE: a row outside any list (the panel's own header, a search result) still works: "move" is the
// caller's to offer instead.
const DETACHED: TaskListState = {
  openMove: () => undefined,
};

export function useTaskListState(): TaskListState {
  return useContext(TaskListContext) ?? DETACHED;
}

export function useTaskSelection(): TaskSelection | null {
  return useContext(TaskSelectionContext);
}

const NO_SUBSCRIPTION = () => () => undefined;

// NOTE: a row's own part of the selection: 0 while the list is not selecting, 1 when it is and this
// row is not picked, 2 when it is picked. A number, so the snapshot compares by value.
export function useRowSelection(id: string): 0 | 1 | 2 {
  const selection = useTaskSelection();
  return useSyncExternalStore(selection?.subscribe ?? NO_SUBSCRIPTION, () => {
    if (!selection?.active()) return 0;
    return selection.has(id) ? 2 : 1;
  });
}
