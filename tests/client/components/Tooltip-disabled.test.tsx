/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { Tooltip } from "@/client/components/Tooltip";

// NOTE: fazer-ai/projects#412. A tooltip asked to open while disabled must not open later, when it is
// enabled again, on the strength of that old request: the bell's tooltip opened on the focus returned
// from its list (disabled, quiet), Radix never reported the close that followed, and enabling it again
// on the blur showed it behind the discard confirmation.
afterEach(cleanup);

function Harness({ disabled }: { disabled: boolean }) {
  return (
    <TooltipPrimitive.Provider delayDuration={0}>
      <Tooltip content="Inbox" disabled={disabled}>
        <button type="button">Bell</button>
      </Tooltip>
      <button type="button">Elsewhere</button>
    </TooltipPrimitive.Provider>
  );
}

describe("a disabled Tooltip (#412)", () => {
  test("a focus while disabled does not open it once enabled, after the focus left", async () => {
    const { rerender } = render(<Harness disabled />);
    const bell = screen.getByRole("button", { name: "Bell" });
    await act(async () => {
      bell.focus();
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    await act(async () => {
      screen.getByRole("button", { name: "Elsewhere" }).focus();
    });
    rerender(<Harness disabled={false} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  test("enabled, a focus still opens it", async () => {
    render(<Harness disabled={false} />);
    await act(async () => {
      fireEvent.focus(screen.getByRole("button", { name: "Bell" }));
    });
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
  });
});
