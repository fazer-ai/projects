/// <reference lib="dom" />

import { describe, expect, test } from "bun:test";
import { fireEvent, render, screen } from "@testing-library/react";
import { memo, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import {
  TaskListProvider,
  useTaskListState,
} from "@/client/components/tasks/TaskListContext";

// NOTE: `MoveTaskDialog`, always mounted by `TaskListProvider`, reads `useToast()`, and the bulk merge
// it mounts (fazer-ai/projects#1314) links to the merged task, so it needs a router, as every list has.
function Wrapped({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter>
      <ToastProvider>{children}</ToastProvider>
    </MemoryRouter>
  );
}

// NOTE: `TaskListProvider` used to also hold `kept` (a completed or rolled row shown ahead of the
// reread that would move or drop it) plus `keep()`/`retireConfirmed()`. Team review after rounds
// 9-11 asked for it to become one overlay cleared on this list's own next successful read, with no
// per-id revalidation; it does not fit that shape (a recurring task's roll is confirmed by the very
// read the completion itself triggers, so the row would vanish before ever being seen kept), so it
// was dropped rather than patched again (see `TaskListContext.tsx`, `decisions[]` for this round).
// All that is left here is `openMove`, exercised end to end by `TaskRow.test.tsx`'s move scenario;
// this file only pins the provider rendering its children and the DETACHED fallback.
describe("TaskListProvider", () => {
  test("renders its children under a real context value", () => {
    render(
      <Wrapped>
        <TaskListProvider>
          <span>child</span>
        </TaskListProvider>
      </Wrapped>,
    );
    expect(screen.getByText("child")).toBeInTheDocument();
  });
});

test("the value holds still when the list around it renders again", () => {
  // NOTE: #102. Every row of a board reads it; a new value on each render of the board rendered
  // every mounted row again, three times over while a list loaded.
  let renders = 0;
  const Row = memo(function Row() {
    useTaskListState();
    renders += 1;
    return null;
  });
  const tree = (n: number) => (
    <Wrapped>
      <TaskListProvider>
        <span>{n}</span>
        <Row />
      </TaskListProvider>
    </Wrapped>
  );
  const view = render(tree(1));
  view.rerender(tree(2));
  view.rerender(tree(3));
  expect(screen.getByText("3")).toBeInTheDocument();
  expect(renders).toBe(1);
});

describe("useTaskListState() outside any provider (the task panel, a search result)", () => {
  test("falls back to a detached openMove that is a no-op", () => {
    function Detached() {
      const state = useTaskListState();
      return (
        <button type="button" onClick={() => state.openMove({} as never)}>
          move
        </button>
      );
    }
    render(<Detached />);
    // No provider above it: clicking does not throw, and there is nothing else to assert.
    fireEvent.click(screen.getByRole("button", { name: "move" }));
  });
});
