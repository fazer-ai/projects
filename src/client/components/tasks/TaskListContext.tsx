import { createContext, type ReactNode, useContext, useMemo } from "react";
import { useModalController } from "@/client/components/Modal";
import { MoveTaskDialog } from "@/client/components/tasks/MoveTaskDialog";
import type { Task } from "@/client/lib/tasks";

// NOTE: carries no row state: a row on screen is its list's own last read, and a completed task,
// recurring or not, leaves with the reread that no longer lists it (fazer-ai/projects#547).
export interface TaskListState {
  openMove: (task: Task) => void;
}

const TaskListContext = createContext<TaskListState | null>(null);

export function TaskListProvider({ children }: { children: ReactNode }) {
  const move = useModalController<Task>();
  // NOTE: the same value across renders, since every row of the list reads it: a new one each time
  // the board rendered rendered every mounted row again with it (#102).
  const value = useMemo<TaskListState>(
    () => ({ openMove: move.open }),
    [move.open],
  );
  return (
    <TaskListContext.Provider value={value}>
      {children}
      <MoveTaskDialog modal={move} />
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
