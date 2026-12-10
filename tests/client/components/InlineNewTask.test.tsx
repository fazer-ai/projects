/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { InlineNewTask } from "@/client/components/board/InlineNewTask";

afterEach(cleanup);

function ghostRow(blocked: boolean, onOpen: () => void) {
  render(
    <InlineNewTask
      label="New task"
      inputLabel="Task title"
      variant="row"
      open={false}
      title=""
      autoFocus={false}
      onOpen={onOpen}
      onTitleChange={() => {}}
      onClose={() => {}}
      onFocusChange={() => {}}
      onSubmit={() => {}}
      busy={false}
      blocked={blocked}
    />,
  );
  return screen.getByRole("button", { name: "New task" });
}

describe("InlineNewTask", () => {
  // NOTE: while another ghost row's create is on its way this one stays closed (R5 review): it says
  // why, and a click does nothing.
  test("a blocked ghost row does not open, and says a task is being created", () => {
    const onOpen = mock(() => {});
    const button = ghostRow(true, onOpen);
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("Creating task…");
    fireEvent.click(button);
    expect(onOpen).not.toHaveBeenCalled();
  });

  test("an unblocked ghost row opens on a click", () => {
    const onOpen = mock(() => {});
    const button = ghostRow(false, onOpen);
    expect(button).not.toHaveAttribute("aria-disabled");
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
