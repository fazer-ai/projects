/// <reference lib="dom" />

import { afterEach, describe, expect, jest, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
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

// NOTE: #1203, from fullstack-master#921. Turned off while open, the tooltip closes through Radix, so
// the next one waits its delay again once the skip-delay is over; turned off while a hover waits out
// its delay, the pending open is dropped and never fires to close another tooltip.
const tooltip = () => document.querySelector('[role="tooltip"]');

function Two() {
  const [off, setOff] = useState(false);
  return (
    <TooltipPrimitive.Provider delayDuration={200} skipDelayDuration={300}>
      <Tooltip content="First" disabled={off}>
        <button type="button">a</button>
      </Tooltip>
      <Tooltip content="Second">
        <button type="button">b</button>
      </Tooltip>
      <button type="button" onClick={() => setOff(true)}>
        off
      </button>
    </TooltipPrimitive.Provider>
  );
}

function onFakeClock(run: () => void) {
  jest.useFakeTimers();
  const frame = globalThis.requestAnimationFrame;
  const cancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) =>
    setTimeout(() => cb(performance.now()), 16) as unknown as number;
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  try {
    run();
  } finally {
    cleanup();
    act(() => jest.runOnlyPendingTimers());
    globalThis.requestAnimationFrame = frame;
    globalThis.cancelAnimationFrame = cancel;
    jest.useRealTimers();
  }
}

describe("a Tooltip turned off (#1203)", () => {
  test("while open, the next tooltip still waits its delay once the skip-delay is over", () => {
    onFakeClock(() => {
      render(<Two />);
      fireEvent.focus(screen.getByRole("button", { name: "a" }));
      expect(tooltip()?.textContent).toBe("First");
      fireEvent.click(screen.getByRole("button", { name: "off" }));
      act(() => jest.advanceTimersByTime(50));
      expect(tooltip()).toBeNull();
      act(() => jest.advanceTimersByTime(400));
      fireEvent.pointerMove(screen.getByRole("button", { name: "b" }), {
        pointerType: "mouse",
      });
      act(() => jest.advanceTimersByTime(100));
      expect(tooltip()).toBeNull();
      act(() => jest.advanceTimersByTime(150));
      expect(tooltip()?.textContent).toBe("Second");
    });
  });

  test("a focus or a hover on it, once off, asks for nothing and leaves another tooltip open", () => {
    onFakeClock(() => {
      render(<Two />);
      fireEvent.click(screen.getByRole("button", { name: "off" }));
      fireEvent.focus(screen.getByRole("button", { name: "b" }));
      expect(tooltip()?.textContent).toBe("Second");
      fireEvent.focus(screen.getByRole("button", { name: "a" }));
      expect(tooltip()?.textContent).toBe("Second");
      fireEvent.pointerMove(screen.getByRole("button", { name: "a" }), {
        pointerType: "mouse",
      });
      act(() => jest.advanceTimersByTime(300));
      expect(tooltip()?.textContent).toBe("Second");
    });
  });

  test("an open that commits together with turning it off still closes through Radix", async () => {
    jest.useFakeTimers();
    try {
      render(<Two />);
      fireEvent.pointerMove(screen.getByRole("button", { name: "a" }), {
        pointerType: "mouse",
      });
      await act(async () => {
        jest.advanceTimersByTime(200);
        fireEvent.click(screen.getByRole("button", { name: "off" }));
      });
      expect(tooltip()).toBeNull();
      act(() => jest.advanceTimersByTime(400));
      fireEvent.pointerMove(screen.getByRole("button", { name: "b" }), {
        pointerType: "mouse",
      });
      act(() => jest.advanceTimersByTime(100));
      expect(tooltip()).toBeNull();
      act(() => jest.advanceTimersByTime(150));
      expect(tooltip()?.textContent).toBe("Second");
    } finally {
      cleanup();
      act(() => jest.runOnlyPendingTimers());
      jest.useRealTimers();
    }
  });

  test("an open that commits together with turning it off spares another tooltip opened in that commit (#1208)", async () => {
    jest.useFakeTimers();
    try {
      render(<Two />);
      fireEvent.pointerMove(screen.getByRole("button", { name: "a" }), {
        pointerType: "mouse",
      });
      await act(async () => {
        jest.advanceTimersByTime(200);
        fireEvent.click(screen.getByRole("button", { name: "off" }));
        fireEvent.focus(screen.getByRole("button", { name: "b" }));
      });
      await act(async () => {});
      expect(tooltip()?.textContent).toBe("Second");
    } finally {
      cleanup();
      act(() => jest.runOnlyPendingTimers());
      jest.useRealTimers();
    }
  });

  test("a tooltip still fading out does not count as open, so the batched close goes through Radix", async () => {
    jest.useFakeTimers();
    const fading = document.createElement("div");
    fading.setAttribute("data-tooltip-content", "on");
    fading.setAttribute("data-state", "closed");
    document.body.append(fading);
    try {
      render(<Two />);
      fireEvent.pointerMove(screen.getByRole("button", { name: "a" }), {
        pointerType: "mouse",
      });
      await act(async () => {
        jest.advanceTimersByTime(200);
        fireEvent.click(screen.getByRole("button", { name: "off" }));
      });
      expect(tooltip()).toBeNull();
      act(() => jest.advanceTimersByTime(400));
      fireEvent.pointerMove(screen.getByRole("button", { name: "b" }), {
        pointerType: "mouse",
      });
      act(() => jest.advanceTimersByTime(100));
      expect(tooltip()).toBeNull();
    } finally {
      fading.remove();
      cleanup();
      act(() => jest.runOnlyPendingTimers());
      jest.useRealTimers();
    }
  });

  test("the close asked again after turning it off spares a tooltip opened meanwhile", async () => {
    render(<Two />);
    fireEvent.focus(screen.getByRole("button", { name: "a" }));
    expect(tooltip()?.textContent).toBe("First");
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "off" }));
    });
    fireEvent.focus(screen.getByRole("button", { name: "b" }));
    await act(async () => {});
    expect(tooltip()?.textContent).toBe("Second");
  });

  test("during a hover's delay, its pending open never fires to close another tooltip", () => {
    onFakeClock(() => {
      render(<Two />);
      fireEvent.pointerMove(screen.getByRole("button", { name: "a" }), {
        pointerType: "mouse",
      });
      act(() => jest.advanceTimersByTime(50));
      fireEvent.click(screen.getByRole("button", { name: "off" }));
      fireEvent.focus(screen.getByRole("button", { name: "b" }));
      expect(tooltip()?.textContent).toBe("Second");
      act(() => jest.advanceTimersByTime(300));
      expect(tooltip()?.textContent).toBe("Second");
    });
  });
});

// NOTE: from fullstack-master#925. Turned off, a tooltip never shows its content, so no exit animation
// shows it fading, and one turned off does not count as another open tooltip, so two turned off in the
// same commit still close through Radix.
describe("a Tooltip turned off as it opens (#925)", () => {
  async function onFakeClockAsync(run: () => Promise<void>) {
    jest.useFakeTimers();
    try {
      await run();
    } finally {
      cleanup();
      act(() => jest.runOnlyPendingTimers());
      jest.useRealTimers();
    }
  }

  test("never shows its content, so no exit animation shows it fading", async () => {
    await onFakeClockAsync(async () => {
      render(<Two />);
      fireEvent.pointerMove(screen.getByRole("button", { name: "a" }), {
        pointerType: "mouse",
      });
      act(() => {
        jest.advanceTimersByTime(200);
        fireEvent.click(screen.getByRole("button", { name: "off" }));
      });
      const content = document.querySelector("[data-tooltip-content]");
      expect(content === null || content.classList.contains("hidden")).toBe(
        true,
      );
      await act(async () => {});
    });
  });

  test("two turned off in the same commit still close through Radix", async () => {
    await onFakeClockAsync(async () => {
      function BothOff() {
        const [off, setOff] = useState(false);
        return (
          <TooltipPrimitive.Provider
            delayDuration={200}
            skipDelayDuration={300}
          >
            <Tooltip content="First" disabled={off}>
              <button type="button">a</button>
            </Tooltip>
            <Tooltip content="Other" disabled={off}>
              <button type="button">c</button>
            </Tooltip>
            <Tooltip content="Second">
              <button type="button">b</button>
            </Tooltip>
            <button type="button" onClick={() => setOff(true)}>
              off
            </button>
          </TooltipPrimitive.Provider>
        );
      }
      render(<BothOff />);
      fireEvent.pointerMove(screen.getByRole("button", { name: "a" }), {
        pointerType: "mouse",
      });
      await act(async () => {
        jest.advanceTimersByTime(200);
        fireEvent.focus(screen.getByRole("button", { name: "c" }));
        fireEvent.click(screen.getByRole("button", { name: "off" }));
      });
      expect(tooltip()).toBeNull();
      act(() => jest.advanceTimersByTime(400));
      fireEvent.pointerMove(screen.getByRole("button", { name: "b" }), {
        pointerType: "mouse",
      });
      act(() => jest.advanceTimersByTime(100));
      expect(tooltip()).toBeNull();
      act(() => jest.advanceTimersByTime(150));
      expect(tooltip()?.textContent).toBe("Second");
    });
  });
});

describe("a Tooltip turned off and on again before its deferred close (#1210)", () => {
  test("keeps the tooltip opened again", async () => {
    function Toggle() {
      const [off, setOff] = useState(false);
      return (
        <TooltipPrimitive.Provider delayDuration={200} skipDelayDuration={300}>
          <Tooltip content="First" disabled={off}>
            <button type="button">a</button>
          </Tooltip>
          <button type="button" onClick={() => setOff(true)}>
            off
          </button>
          <button type="button" onClick={() => setOff(false)}>
            on
          </button>
        </TooltipPrimitive.Provider>
      );
    }
    render(<Toggle />);
    fireEvent.focus(screen.getByRole("button", { name: "a" }));
    expect(tooltip()?.textContent).toBe("First");
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "off" }));
    });
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "on" }));
    });
    fireEvent.focus(screen.getByRole("button", { name: "a" }));
    await act(async () => {});
    expect(tooltip()?.textContent).toBe("First");
    cleanup();
  });
});
