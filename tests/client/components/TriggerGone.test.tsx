/// <reference lib="dom" />

import { afterEach, describe, expect, jest, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  type ComponentProps,
  type ReactElement,
  useLayoutEffect,
  useState,
} from "react";
import { HelpPopover } from "@/client/components/HelpPopover";
import { Popover } from "@/client/components/Popover";
import * as RadixPopover from "@/client/components/RadixPopover";
import { Tooltip } from "@/client/components/Tooltip";

// NOTE: fazer-ai/projects#1252, from fullstack-master#741 (collab#1336); issue numbers below are the template's. A tooltip or a popover whose trigger stops being
// shown while it is open (taken out of the page, or under a `display: none`, as a row's hover actions
// when the row stops being hovered) was left open against a rect of zeros, in the top left corner. It closes, and the
// trigger that comes back finds it closed.

// NOTE: #803. A test that unmounts an open popover leaves work queued on the real clock; a test
// that installs fake timers right after would start with it pending, and under some random orders
// its first hover did not open. One macrotask after the cleanup lets it run here.
afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
});

const tooltip = () => document.querySelector('[role="tooltip"]');

function TooltipHarness() {
  const [shown, setShown] = useState(true);
  const [hidden, setHidden] = useState(false);
  return (
    <TooltipPrimitive.Provider delayDuration={0}>
      <div style={{ display: hidden ? "none" : "block" }}>
        <Tooltip content="Mensagem">
          {
            (shown ? (
              <button type="button">m</button>
            ) : null) as unknown as ReactElement
          }
        </Tooltip>
      </div>
      <button type="button" onClick={() => setShown((s) => !s)}>
        toggle
      </button>
      <button type="button" onClick={() => setHidden((h) => !h)}>
        hide
      </button>
    </TooltipPrimitive.Provider>
  );
}

function PopoverHarness() {
  const [shown, setShown] = useState(true);
  return (
    <>
      <Popover content="Ajuda do campo" label="Ajuda">
        {
          (shown ? (
            <button type="button">?</button>
          ) : null) as unknown as ReactElement
        }
      </Popover>
      <button type="button" onClick={() => setShown((s) => !s)}>
        toggle
      </button>
    </>
  );
}

function HelpHarness() {
  const [hidden, setHidden] = useState(false);
  return (
    <>
      <div style={{ display: hidden ? "none" : "block" }}>
        <HelpPopover content="O que este campo faz" label="Campo" />
      </div>
      <button type="button" onClick={() => setHidden((h) => !h)}>
        hide
      </button>
    </>
  );
}

describe("a tooltip whose trigger stops being shown", () => {
  test("closes when the trigger leaves the page, and stays closed when it comes back", async () => {
    render(<TooltipHarness />);
    fireEvent.focus(screen.getByRole("button", { name: "m" }));
    await waitFor(() => expect(tooltip()?.textContent).toBe("Mensagem"));
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    await waitFor(() => expect(tooltip()).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    expect(tooltip()).toBeNull();
    // NOTE: and opens again the usual way.
    fireEvent.focus(screen.getByRole("button", { name: "m" }));
    await waitFor(() => expect(tooltip()?.textContent).toBe("Mensagem"));
  });

  // NOTE: Radix keeps on its trigger that a pointer move opened it until a pointerleave, which a
  // trigger taken out of the page never sends: the button that comes back has to open on its first
  // hover, not on the second.
  test("a hover opens it again on the first move over the trigger that came back", async () => {
    render(<TooltipHarness />);
    const first = screen.getByRole("button", { name: "m" });
    fireEvent.pointerMove(first, { pointerType: "mouse" });
    await waitFor(() => expect(tooltip()?.textContent).toBe("Mensagem"));
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    await waitFor(() => expect(tooltip()).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    fireEvent.pointerMove(screen.getByRole("button", { name: "m" }), {
      pointerType: "mouse",
    });
    await waitFor(() => expect(tooltip()?.textContent).toBe("Mensagem"));
  });

  // NOTE: fazer-ai/projects#1696. The open still waiting its delay goes with its trigger: fired, it
  // closed the tooltip another button had opened meanwhile, and left the next ones with no delay.
  test("a trigger taken out before its tooltip opens leaves another one's open", async () => {
    const wait = (ms: number) =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      });
    function Two() {
      const [shown, setShown] = useState(true);
      return (
        <TooltipPrimitive.Provider delayDuration={300} skipDelayDuration={50}>
          <Tooltip content="First">
            {
              (shown ? (
                <button type="button">a</button>
              ) : null) as unknown as ReactElement
            }
          </Tooltip>
          <Tooltip content="Second">
            <button type="button">b</button>
          </Tooltip>
          <button type="button" onClick={() => setShown((s) => !s)}>
            toggle
          </button>
        </TooltipPrimitive.Provider>
      );
    }
    render(<Two />);
    const toggle = screen.getByRole("button", { name: "toggle" });
    const b = screen.getByRole("button", { name: "b" });
    fireEvent.pointerMove(screen.getByRole("button", { name: "a" }), {
      pointerType: "mouse",
    });
    fireEvent.click(toggle);
    fireEvent.focus(b);
    // NOTE: two waits, since React renders what was set inside an `act` only when it ends.
    await wait(50);
    await wait(450);
    expect(tooltip()?.textContent).toBe("Second");
    fireEvent.blur(b);
    await wait(150);
    expect(tooltip()).toBeNull();
    fireEvent.click(toggle);
    fireEvent.pointerMove(screen.getByRole("button", { name: "a" }), {
      pointerType: "mouse",
    });
    expect(tooltip()).toBeNull();
    await waitFor(() => expect(tooltip()?.textContent).toBe("First"));
  });

  // NOTE: #750. Radix keeps on its trigger that a pointer move opened the tooltip until a
  // pointerleave, which a button hidden under a pointer that did not move never gets (the people
  // list's row actions when the list reorders): the first hover once it is shown again opens it.
  // And a move that reaches a trigger already hidden asks Radix for nothing (s5 of
  // #743). Also after an Escape left the mark with the pointer resting on
  // the trigger (the Escape case). On the fake clock, so a pending open cannot stand in for one.
  for (const [what, how] of [
    ["opened by a hover and then hidden", "open"],
    ["moved over while hidden", "hidden"],
    ["dismissed with Escape and then hidden", "escape"],
  ] as const)
    test(`a trigger ${what} opens on the first hover once it is shown again`, () => {
      jest.useFakeTimers();
      const frame = globalThis.requestAnimationFrame;
      const cancel = globalThis.cancelAnimationFrame;
      globalThis.requestAnimationFrame = (cb) =>
        setTimeout(() => cb(performance.now()), 16) as unknown as number;
      globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
      try {
        render(<TooltipHarness />);
        const hide = () =>
          fireEvent.click(screen.getByRole("button", { name: "hide" }));
        const move = () =>
          fireEvent.pointerMove(
            screen.getByRole("button", { name: "m", hidden: true }),
            { pointerType: "mouse" },
          );
        if (how === "hidden") {
          hide();
          move();
        } else {
          move();
          act(() => jest.advanceTimersByTime(50));
          expect(tooltip()?.textContent).toBe("Mensagem");
          if (how === "escape") {
            fireEvent.keyDown(document.body, { key: "Escape" });
            act(() => jest.advanceTimersByTime(100));
            expect(tooltip()).toBeNull();
            // NOTE: the pointer still over the trigger does not open it again (Radix's mark).
            move();
            act(() => jest.advanceTimersByTime(100));
            expect(tooltip()).toBeNull();
          }
          hide();
        }
        act(() => jest.advanceTimersByTime(100));
        expect(tooltip()).toBeNull();
        hide();
        act(() => jest.advanceTimersByTime(100));
        expect(tooltip()).toBeNull();
        move();
        act(() => jest.advanceTimersByTime(100));
        expect(tooltip()?.textContent).toBe("Mensagem");
      } finally {
        cleanup();
        act(() => jest.runOnlyPendingTimers());
        globalThis.requestAnimationFrame = frame;
        globalThis.cancelAnimationFrame = cancel;
        jest.useRealTimers();
      }
    });

  // NOTE: #750. A move on a hidden trigger asks for no open, so the provider is left as it was: a
  // refused open and its close would start the skip-delay window, and the next tooltip would open
  // at once instead of waiting its delay.
  test("a move on a hidden trigger leaves the next tooltip waiting its delay", () => {
    jest.useFakeTimers();
    const frame = globalThis.requestAnimationFrame;
    const cancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) =>
      setTimeout(() => cb(performance.now()), 16) as unknown as number;
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    try {
      render(
        <TooltipPrimitive.Provider delayDuration={200} skipDelayDuration={300}>
          <div style={{ display: "none" }}>
            <Tooltip content="Primeiro">
              <button type="button">a</button>
            </Tooltip>
          </div>
          <Tooltip content="Segundo">
            <button type="button">b</button>
          </Tooltip>
        </TooltipPrimitive.Provider>,
      );
      fireEvent.pointerMove(
        screen.getByRole("button", { name: "a", hidden: true }),
        { pointerType: "mouse" },
      );
      act(() => jest.advanceTimersByTime(250));
      expect(tooltip()).toBeNull();
      fireEvent.pointerMove(screen.getByRole("button", { name: "b" }), {
        pointerType: "mouse",
      });
      act(() => jest.advanceTimersByTime(100));
      expect(tooltip()).toBeNull();
      act(() => jest.advanceTimersByTime(150));
      expect(tooltip()?.textContent).toBe("Segundo");
    } finally {
      cleanup();
      act(() => jest.runOnlyPendingTimers());
      globalThis.requestAnimationFrame = frame;
      globalThis.cancelAnimationFrame = cancel;
      jest.useRealTimers();
    }
  });

  // NOTE: #750. Dismissed with Escape, the pointer resting on it, and then
  // replaced by another element: the new one opens on its first hover.
  test("a trigger replaced after an Escape opens on the first hover over the new element", async () => {
    function Swap() {
      const [k, setK] = useState(0);
      return (
        <TooltipPrimitive.Provider delayDuration={0}>
          <Tooltip content="Mensagem">
            <button type="button" key={k}>
              m
            </button>
          </Tooltip>
          <button type="button" onClick={() => setK((x) => x + 1)}>
            swap
          </button>
        </TooltipPrimitive.Provider>
      );
    }
    render(<Swap />);
    fireEvent.pointerMove(screen.getByRole("button", { name: "m" }), {
      pointerType: "mouse",
    });
    await waitFor(() => expect(tooltip()).not.toBeNull());
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(tooltip()).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "swap" }));
    fireEvent.pointerMove(screen.getByRole("button", { name: "m" }), {
      pointerType: "mouse",
    });
    await waitFor(() => expect(tooltip()?.textContent).toBe("Mensagem"));
  });

  // NOTE: #750. With another tooltip open the provider skips the delay, so an
  // open asked for a hidden trigger would close the one on screen at once.
  test("a move on a hidden trigger leaves another open tooltip open", async () => {
    render(
      <TooltipPrimitive.Provider delayDuration={200}>
        <div style={{ display: "none" }}>
          <Tooltip content="Primeiro">
            <button type="button">a</button>
          </Tooltip>
        </div>
        <Tooltip content="Segundo">
          <button type="button">b</button>
        </Tooltip>
      </TooltipPrimitive.Provider>,
    );
    fireEvent.focus(screen.getByRole("button", { name: "b" }));
    await waitFor(() => expect(tooltip()?.textContent).toBe("Segundo"));
    await act(async () => {
      fireEvent.pointerMove(
        screen.getByRole("button", { name: "a", hidden: true }),
        { pointerType: "mouse" },
      );
    });
    expect(tooltip()?.textContent).toBe("Segundo");
  });

  // NOTE: #750. A pointer that already left owes the trigger nothing: hidden afterwards, it is not
  // told again that the pointer left, and nothing keeps watching it.
  test("a trigger the pointer already left is not told again when it is hidden", () => {
    jest.useFakeTimers();
    const frame = globalThis.requestAnimationFrame;
    const cancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) =>
      setTimeout(() => cb(performance.now()), 16) as unknown as number;
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    try {
      let left = 0;
      function Row() {
        const [hidden, setHidden] = useState(false);
        return (
          <TooltipPrimitive.Provider delayDuration={0}>
            <div style={{ display: hidden ? "none" : "block" }}>
              <Tooltip content="Mensagem">
                <button type="button" onPointerLeave={() => left++}>
                  m
                </button>
              </Tooltip>
            </div>
            <button type="button" onClick={() => setHidden(true)}>
              hide
            </button>
          </TooltipPrimitive.Provider>
        );
      }
      render(<Row />);
      const m = screen.getByRole("button", { name: "m" });
      fireEvent.pointerMove(m, { pointerType: "mouse" });
      act(() => jest.advanceTimersByTime(50));
      fireEvent.pointerLeave(m, { pointerType: "mouse" });
      act(() => jest.advanceTimersByTime(100));
      expect(left).toBe(1);
      fireEvent.click(screen.getByRole("button", { name: "hide" }));
      act(() => jest.advanceTimersByTime(100));
      expect(left).toBe(1);
    } finally {
      cleanup();
      act(() => jest.runOnlyPendingTimers());
      globalThis.requestAnimationFrame = frame;
      globalThis.cancelAnimationFrame = cancel;
      jest.useRealTimers();
    }
  });

  // NOTE: #750. What tells Radix the pointer left the hidden trigger reaches the trigger alone: the
  // row around it, whose hover state shows its actions, does not see the pointer leave.
  test("closing for a hidden trigger tells no ancestor the pointer left", async () => {
    const left: string[] = [];
    function Row() {
      const [hidden, setHidden] = useState(false);
      return (
        <TooltipPrimitive.Provider delayDuration={0}>
          <div onPointerLeave={() => left.push("row")}>
            <div style={{ display: hidden ? "none" : "block" }}>
              <Tooltip content="Mensagem">
                <button type="button">m</button>
              </Tooltip>
            </div>
          </div>
          <button type="button" onClick={() => setHidden(true)}>
            hide
          </button>
        </TooltipPrimitive.Provider>
      );
    }
    // NOTE: a document listener that tracks the pointer reads where it last moved, not (0, 0).
    const seen: [number, number][] = [];
    const track = (e: PointerEvent) => {
      if (e.type === "pointerout") seen.push([e.clientX, e.clientY]);
    };
    document.addEventListener("pointerout", track, true);
    try {
      render(<Row />);
      fireEvent.pointerMove(screen.getByRole("button", { name: "m" }), {
        pointerType: "mouse",
        clientX: 40,
        clientY: 30,
      });
      await waitFor(() => expect(tooltip()).not.toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "hide" }));
      await waitFor(() => expect(tooltip()).toBeNull());
      expect(left).toEqual([]);
      expect(seen).toEqual([[40, 30]]);
    } finally {
      document.removeEventListener("pointerout", track, true);
    }
  });

  // NOTE: a child component that hides its own button keeps its state: the
  // tooltip closes without remounting it.
  test("a child that renders nothing by its own state is not remounted when it closes", async () => {
    let hide: () => void = () => {};
    // NOTE: a trigger component takes what the Slot hands it (the ref and the handlers) as props.
    function Own(props: ComponentProps<"button">) {
      const [gone, setGone] = useState(false);
      hide = () => setGone(true);
      return gone ? null : (
        <button type="button" {...props}>
          own
        </button>
      );
    }
    render(
      <TooltipPrimitive.Provider delayDuration={0}>
        <Tooltip content="Próprio">
          <Own />
        </Tooltip>
      </TooltipPrimitive.Provider>,
    );
    fireEvent.focus(screen.getByRole("button", { name: "own" }));
    await waitFor(() => expect(tooltip()?.textContent).toBe("Próprio"));
    act(() => hide());
    await waitFor(() => expect(tooltip()).toBeNull());
    expect(screen.queryByRole("button", { name: "own" })).toBeNull();
  });

  // NOTE: #750, review r2 of #751. Dismissed with Escape, the pointer resting on it, a child that
  // takes its own button out for a frame and renders it again later: the mark Radix still holds is
  // cleared on the button that comes back, which opens on its first hover.
  test("a button its child takes out for a frame after an Escape opens on the first hover when it is back", () => {
    jest.useFakeTimers();
    const frame = globalThis.requestAnimationFrame;
    const cancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) =>
      setTimeout(() => cb(performance.now()), 16) as unknown as number;
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    try {
      let setGone: (gone: boolean) => void = () => {};
      let leaves = 0;
      function Own(props: ComponentProps<"button">) {
        const [gone, set] = useState(false);
        setGone = set;
        return gone ? null : (
          <button
            type="button"
            {...props}
            onPointerLeave={(e) => {
              leaves++;
              props.onPointerLeave?.(e);
            }}
          >
            own
          </button>
        );
      }
      render(
        <TooltipPrimitive.Provider delayDuration={0}>
          <Tooltip content="Próprio">
            <Own />
          </Tooltip>
        </TooltipPrimitive.Provider>,
      );
      const move = () =>
        fireEvent.pointerMove(screen.getByRole("button", { name: "own" }), {
          pointerType: "mouse",
        });
      move();
      act(() => jest.advanceTimersByTime(50));
      expect(tooltip()?.textContent).toBe("Próprio");
      fireEvent.keyDown(document.body, { key: "Escape" });
      act(() => jest.advanceTimersByTime(100));
      expect(tooltip()).toBeNull();
      act(() => setGone(true));
      act(() => jest.advanceTimersByTime(100));
      act(() => setGone(false));
      act(() => jest.advanceTimersByTime(100));
      expect(tooltip()).toBeNull();
      expect(leaves).toBe(1);
      move();
      act(() => jest.advanceTimersByTime(100));
      expect(tooltip()?.textContent).toBe("Próprio");
      // NOTE: the leave owed was paid once: a later round trip with the mark cleared by a real leave
      // owes nothing.
      fireEvent.pointerLeave(screen.getByRole("button", { name: "own" }), {
        pointerType: "mouse",
      });
      act(() => jest.advanceTimersByTime(100));
      const paid = leaves;
      act(() => setGone(true));
      act(() => jest.advanceTimersByTime(100));
      act(() => setGone(false));
      act(() => jest.advanceTimersByTime(100));
      expect(leaves).toBe(paid);
    } finally {
      cleanup();
      act(() => jest.runOnlyPendingTimers());
      globalThis.requestAnimationFrame = frame;
      globalThis.cancelAnimationFrame = cancel;
      jest.useRealTimers();
    }
  });

  // NOTE: #750, review r2 of #751. A move the child canceled never reached Radix, so there is no
  // mark to clear: hiding the button afterwards tells it nothing.
  test("a move the child canceled leaves nothing to tell when the button is hidden", () => {
    jest.useFakeTimers();
    const frame = globalThis.requestAnimationFrame;
    const cancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) =>
      setTimeout(() => cb(performance.now()), 16) as unknown as number;
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    try {
      let left = 0;
      function Row() {
        const [hidden, setHidden] = useState(false);
        return (
          <TooltipPrimitive.Provider delayDuration={0}>
            <div style={{ display: hidden ? "none" : "block" }}>
              <Tooltip content="Mensagem">
                <button
                  type="button"
                  onPointerMove={(e) => e.preventDefault()}
                  onPointerLeave={() => left++}
                >
                  m
                </button>
              </Tooltip>
            </div>
            <button type="button" onClick={() => setHidden(true)}>
              hide
            </button>
          </TooltipPrimitive.Provider>
        );
      }
      render(<Row />);
      fireEvent.pointerMove(screen.getByRole("button", { name: "m" }), {
        pointerType: "mouse",
      });
      act(() => jest.advanceTimersByTime(50));
      expect(tooltip()).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "hide" }));
      act(() => jest.advanceTimersByTime(100));
      expect(left).toBe(0);
    } finally {
      cleanup();
      act(() => jest.runOnlyPendingTimers());
      globalThis.requestAnimationFrame = frame;
      globalThis.cancelAnimationFrame = cancel;
      jest.useRealTimers();
    }
  });

  // NOTE: positioned against a trigger with no box the content is in the top left corner, so it is
  // hidden in the very commit that takes the trigger out, before anything is painted, and not left
  // to the close (whose exit animation would play there; seen frame by frame by the verifier).
  test("the content is hidden in the commit that takes the trigger out", async () => {
    const seen: string[] = [];
    function Spy({ shown }: { shown: boolean }) {
      useLayoutEffect(() => {
        if (shown) return;
        const box = document.querySelector<HTMLElement>('[role="tooltip"]');
        seen.push(box ? box.style.display || "shown" : "gone");
      }, [shown]);
      return null;
    }
    function Harness() {
      const [shown, setShown] = useState(true);
      return (
        <TooltipPrimitive.Provider delayDuration={0}>
          <Tooltip content="Mensagem">
            {
              (shown ? (
                <button type="button">m</button>
              ) : null) as unknown as ReactElement
            }
          </Tooltip>
          <Spy shown={shown} />
          <button type="button" onClick={() => setShown(false)}>
            toggle
          </button>
        </TooltipPrimitive.Provider>
      );
    }
    render(<Harness />);
    fireEvent.focus(screen.getByRole("button", { name: "m" }));
    await waitFor(() => expect(tooltip()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    expect(seen).toEqual(["none"]);
    await waitFor(() => expect(tooltip()).toBeNull());
  });

  // NOTE: a child with an inline callback ref has it cleared and set again on
  // every render, on the same element: the tooltip stays open and shown.
  test("a parent render that sets the child's inline ref again leaves it open and shown", async () => {
    function Parent() {
      const [n, setN] = useState(0);
      return (
        <TooltipPrimitive.Provider delayDuration={0}>
          <Tooltip content="Mensagem">
            <button type="button" ref={(el) => void el}>
              m{n}
            </button>
          </Tooltip>
          <button type="button" onClick={() => setN((x) => x + 1)}>
            render
          </button>
        </TooltipPrimitive.Provider>
      );
    }
    render(<Parent />);
    fireEvent.focus(screen.getByRole("button", { name: "m0" }));
    await waitFor(() => expect(tooltip()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "render" }));
    await act(async () => {});
    const box = tooltip() as HTMLElement | null;
    expect(box).not.toBeNull();
    expect(box?.style.display).toBe("");
  });

  // NOTE: closed by a blur, the box stays for its exit animation, and the
  // Tab that moved focus out of a row also hides the row's actions: the closing box
  // is hidden too, or it would fade out in the corner.
  test("a box still fading out is hidden when its trigger loses its box", async () => {
    // NOTE: happy-dom computes no animation from a stylesheet, and Radix's Presence keeps a closed
    // box only while it reads an animation name from it: the box reports one, as a browser would.
    const real = window.getComputedStyle;
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      const style = real.call(window, el, pseudo);
      if (!el.matches?.('[role="tooltip"]')) return style;
      // NOTE: read when asked, as a live computed style is: an exit animation once it is closed.
      return new Proxy(style, {
        get: (target, key) =>
          key === "animationName"
            ? el.getAttribute("data-state") === "closed"
              ? "fade-away"
              : "none"
            : Reflect.get(target, key, target),
      });
    }) as typeof window.getComputedStyle;
    try {
      function Row() {
        const [hidden, setHidden] = useState(false);
        return (
          <TooltipPrimitive.Provider delayDuration={0}>
            <div style={{ display: hidden ? "none" : "block" }}>
              <Tooltip content="Mensagem">
                <button type="button">m</button>
              </Tooltip>
            </div>
            <button type="button" onClick={() => setHidden(true)}>
              hide
            </button>
            <button type="button" onClick={() => setHidden(false)}>
              show
            </button>
          </TooltipPrimitive.Provider>
        );
      }
      render(<Row />);
      const trigger = screen.getByRole("button", { name: "m" });
      fireEvent.focus(trigger);
      await waitFor(() => expect(tooltip()).not.toBeNull());
      fireEvent.blur(trigger);
      await waitFor(() =>
        expect(tooltip()?.getAttribute("data-state")).toBe("closed"),
      );
      expect((tooltip() as HTMLElement).style.display).toBe("");
      const box = tooltip() as HTMLElement;
      fireEvent.click(screen.getByRole("button", { name: "hide" }));
      // NOTE: hidden, and its cut-short animation reported as ended, so Radix unmounts it and its
      // dismissable layer.
      await waitFor(() => expect(tooltip()).toBeNull());
      expect(box.style.display).toBe("none");
      // NOTE: and the tooltip opens again, shown.
      fireEvent.click(screen.getByRole("button", { name: "show" }));
      fireEvent.focus(screen.getByRole("button", { name: "m" }));
      await waitFor(() =>
        expect(tooltip()?.getAttribute("data-state")).not.toBe("closed"),
      );
      expect((tooltip() as HTMLElement).style.display).toBe("");
    } finally {
      window.getComputedStyle = real;
    }
  });

  // NOTE: closed, the trigger is watched while the box fades out, and the watch
  // ends with the box: no observer is left on a trigger whose tooltip closed.
  test("the watch on a closed tooltip's trigger ends when its box unmounts", async () => {
    // NOTE: the observers watching the trigger (Radix's popper keeps its own on the box).
    const live = new Map<object, Element>();
    const onTrigger = () =>
      [...live.values()].filter((el) => el.textContent === "m").length;
    const Real = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe(el: Element) {
        live.set(this, el);
      }
      unobserve() {}
      disconnect() {
        live.delete(this);
      }
    } as unknown as typeof ResizeObserver;
    const real = window.getComputedStyle;
    window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
      const style = real.call(window, el, pseudo);
      if (!el.matches?.('[role="tooltip"]')) return style;
      return new Proxy(style, {
        get: (target, key) =>
          key === "animationName"
            ? el.getAttribute("data-state") === "closed"
              ? "fade-away"
              : "none"
            : Reflect.get(target, key, target),
      });
    }) as typeof window.getComputedStyle;
    try {
      render(
        <TooltipPrimitive.Provider delayDuration={0}>
          <Tooltip content="Mensagem">
            <button type="button">m</button>
          </Tooltip>
        </TooltipPrimitive.Provider>,
      );
      const trigger = screen.getByRole("button", { name: "m" });
      fireEvent.focus(trigger);
      await waitFor(() => expect(tooltip()).not.toBeNull());
      fireEvent.blur(trigger);
      await waitFor(() =>
        expect(tooltip()?.getAttribute("data-state")).toBe("closed"),
      );
      expect(onTrigger()).toBe(1);
      const end = new Event("animationend", { bubbles: true });
      Object.defineProperty(end, "animationName", { value: "fade-away" });
      act(() => {
        tooltip()?.dispatchEvent(end);
      });
      await waitFor(() => expect(tooltip()).toBeNull());
      await waitFor(() => expect(onTrigger()).toBe(0));
    } finally {
      window.getComputedStyle = real;
      globalThis.ResizeObserver = Real;
    }
  });

  // NOTE: another element put in the trigger's place in the same commit did not open the tooltip.
  // Opened by a move, so Radix holds its mark when the element is replaced (#750).
  test("closes when its trigger is replaced by another element in one commit", async () => {
    function Swap() {
      const [k, setK] = useState(0);
      return (
        <TooltipPrimitive.Provider delayDuration={0}>
          <Tooltip content="Mensagem">
            <button type="button" key={k}>
              m
            </button>
          </Tooltip>
          <button type="button" onClick={() => setK((x) => x + 1)}>
            swap
          </button>
        </TooltipPrimitive.Provider>
      );
    }
    render(<Swap />);
    fireEvent.pointerMove(screen.getByRole("button", { name: "m" }), {
      pointerType: "mouse",
    });
    await waitFor(() => expect(tooltip()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "swap" }));
    await waitFor(() => expect(tooltip()).toBeNull());
    // NOTE: the mark the move left on the old element does not keep the new one from opening
    // (the replaced case).
    fireEvent.pointerMove(screen.getByRole("button", { name: "m" }), {
      pointerType: "mouse",
    });
    await waitFor(() => expect(tooltip()?.textContent).toBe("Mensagem"));
  });

  // NOTE: fazer-ai/projects#1252, seen by its verifier: a trigger under `visibility: hidden` keeps
  // its box, and the tooltip beside it stayed open for nothing.
  test("closes when an ancestor turns `visibility: hidden`", async () => {
    function Invisible() {
      const [hidden, setHidden] = useState(false);
      return (
        <TooltipPrimitive.Provider delayDuration={0}>
          <div style={{ visibility: hidden ? "hidden" : "visible" }}>
            <Tooltip content="Mensagem">
              <button type="button">m</button>
            </Tooltip>
          </div>
          <button type="button" onClick={() => setHidden((h) => !h)}>
            hide
          </button>
        </TooltipPrimitive.Provider>
      );
    }
    render(<Invisible />);
    fireEvent.focus(screen.getByRole("button", { name: "m" }));
    await waitFor(() => expect(tooltip()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "hide" }));
    await waitFor(() => expect(tooltip()).toBeNull());
  });

  test("closes when an ancestor turns `display: none`", async () => {
    render(<TooltipHarness />);
    fireEvent.focus(screen.getByRole("button", { name: "m" }));
    await waitFor(() => expect(tooltip()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "hide" }));
    await waitFor(() => expect(tooltip()).toBeNull());
  });

  // NOTE: a ResizeObserver never reports an inline box going away, and a plain
  // `<span>` is a supported trigger (a timestamp in a table cell that a breakpoint hides).
  test("closes for an inline trigger under an ancestor that turns `display: none`", async () => {
    function Cell() {
      const [hidden, setHidden] = useState(false);
      return (
        <TooltipPrimitive.Provider delayDuration={0}>
          <p style={{ display: hidden ? "none" : "block" }}>
            <Tooltip content="1 de dezembro, 20:15">
              <span>há 5 min</span>
            </Tooltip>
          </p>
          <button type="button" onClick={() => setHidden(true)}>
            hide
          </button>
        </TooltipPrimitive.Provider>
      );
    }
    render(<Cell />);
    fireEvent.pointerMove(screen.getByText("há 5 min"), {
      pointerType: "mouse",
    });
    await waitFor(() => expect(tooltip()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "hide" }));
    await waitFor(() => expect(tooltip()).toBeNull());
  });

  // NOTE: the close goes through Radix, so the provider starts its skip-delay
  // timer as on any close: past it, the next tooltip waits its delay again instead of opening at once.
  for (const [what, how] of [
    ["hidden", "hide"],
    ["taken out of the page", "remove"],
  ])
    test(`after a trigger is ${what}, the next tooltip still waits its delay`, () => {
      jest.useFakeTimers();
      // NOTE: happy-dom's frames do not run on the fake clock; these do.
      const frame = globalThis.requestAnimationFrame;
      const cancel = globalThis.cancelAnimationFrame;
      globalThis.requestAnimationFrame = (cb) =>
        setTimeout(() => cb(performance.now()), 16) as unknown as number;
      globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
      try {
        function Two() {
          const [hidden, setHidden] = useState(false);
          const [removed, setRemoved] = useState(false);
          return (
            <TooltipPrimitive.Provider
              delayDuration={200}
              skipDelayDuration={300}
            >
              <div style={{ display: hidden ? "none" : "block" }}>
                <Tooltip content="Primeiro">
                  {
                    (removed ? null : (
                      <button type="button">a</button>
                    )) as unknown as ReactElement
                  }
                </Tooltip>
              </div>
              <Tooltip content="Segundo">
                <button type="button">b</button>
              </Tooltip>
              <button type="button" onClick={() => setHidden(true)}>
                hide
              </button>
              <button type="button" onClick={() => setRemoved(true)}>
                remove
              </button>
            </TooltipPrimitive.Provider>
          );
        }
        render(<Two />);
        fireEvent.focus(screen.getByRole("button", { name: "a" }));
        expect(tooltip()?.textContent).toBe("Primeiro");
        fireEvent.click(screen.getByRole("button", { name: how }));
        act(() => jest.advanceTimersByTime(50));
        expect(tooltip()).toBeNull();
        act(() => jest.advanceTimersByTime(400));
        fireEvent.pointerMove(screen.getByRole("button", { name: "b" }), {
          pointerType: "mouse",
        });
        act(() => jest.advanceTimersByTime(100));
        expect(tooltip()).toBeNull();
        act(() => jest.advanceTimersByTime(150));
        expect(tooltip()?.textContent).toBe("Segundo");
      } finally {
        // NOTE: unmounted on the fake clock, which its timers belong to, and those timers run out
        // before the real clock is back (#1109).
        cleanup();
        act(() => jest.runOnlyPendingTimers());
        globalThis.requestAnimationFrame = frame;
        globalThis.cancelAnimationFrame = cancel;
        jest.useRealTimers();
      }
    });

  // NOTE: not even for one render: opened and then closed, it would be painted in the corner
  // first (a delayed open fires from a timer, whose effects can run after the paint).
  test("does not open for a trigger that is not shown", async () => {
    let mounted = 0;
    function Probe() {
      useLayoutEffect(() => {
        mounted++;
      }, []);
      return <>Mensagem</>;
    }
    render(
      <TooltipPrimitive.Provider delayDuration={0}>
        <div style={{ display: "none" }}>
          <Tooltip content={<Probe />}>
            <button type="button">m</button>
          </Tooltip>
        </div>
      </TooltipPrimitive.Provider>,
    );
    // NOTE: with no delay the focus asks to open at once, and act flushes what it renders.
    await act(async () => {
      fireEvent.focus(screen.getByRole("button", { name: "m", hidden: true }));
    });
    expect(mounted).toBe(0);
    expect(tooltip()).toBeNull();
  });
});

describe("a popover whose trigger stops being shown", () => {
  test("a pinned popover closes when its trigger leaves the page, and is closed when it comes back", async () => {
    render(<PopoverHarness />);
    fireEvent.click(screen.getByRole("button", { name: "?" }));
    expect(screen.getByText("Ajuda do campo")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    await waitFor(() =>
      expect(screen.queryByText("Ajuda do campo")).toBeNull(),
    );
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    const back = screen.getByRole("button", { name: "?" });
    expect(screen.queryByText("Ajuda do campo")).toBeNull();
    expect(back.getAttribute("aria-expanded")).toBe("false");
    // NOTE: unpinned too: a hover opens it and leaving closes it, as for a box nobody pinned.
    fireEvent.pointerEnter(back, { pointerType: "mouse" });
    expect(screen.getByText("Ajuda do campo")).toBeTruthy();
    fireEvent.pointerLeave(back, { pointerType: "mouse" });
    await waitFor(() =>
      expect(screen.queryByText("Ajuda do campo")).toBeNull(),
    );
    fireEvent.click(back);
    expect(screen.getByText("Ajuda do campo")).toBeTruthy();
  });

  test("a pinned help closes when an ancestor turns `display: none`", async () => {
    render(<HelpHarness />);
    const trigger = screen.getByRole("button", { name: /Campo/ });
    fireEvent.click(trigger);
    expect(screen.getByText("O que este campo faz")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "hide" }));
    await waitFor(() =>
      expect(screen.queryByText("O que este campo faz")).toBeNull(),
    );
    fireEvent.click(screen.getByRole("button", { name: "hide" }));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });
});

// NOTE: fazer-ai/projects#1252, seen by its verifier on the notification bell: a popover built from
// Radix's own parts stayed open, in the top left corner, when its trigger left. The parts of
// RadixPopover.tsx watch the trigger, controlled or not.
function RawPopoverHarness({ controlled }: { controlled: boolean }) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<
    "shown" | "gone" | "none" | "invisible" | "swapped"
  >("shown");
  const rootProps = controlled ? { open, onOpenChange: setOpen } : {};
  const trigger =
    mode === "swapped" ? (
      <button type="button" key="other">
        bell
      </button>
    ) : (
      <RadixPopover.Trigger asChild key="trigger">
        <button type="button">bell</button>
      </RadixPopover.Trigger>
    );
  return (
    <>
      <RadixPopover.Root {...rootProps}>
        <div
          style={{
            display: mode === "none" ? "none" : "block",
            visibility: mode === "invisible" ? "hidden" : "visible",
          }}
        >
          {mode === "gone" ? null : trigger}
        </div>
        <RadixPopover.Portal>
          <RadixPopover.Content aria-label="Inbox">
            Inbox panel
          </RadixPopover.Content>
        </RadixPopover.Portal>
      </RadixPopover.Root>
      {(["shown", "gone", "none", "invisible", "swapped"] as const).map((m) => (
        <button type="button" key={m} onClick={() => setMode(m)}>
          to-{m}
        </button>
      ))}
      <output data-testid="open">{String(open)}</output>
    </>
  );
}

describe("a popover built from RadixPopover's parts whose trigger stops being shown", () => {
  for (const controlled of [true, false])
    for (const mode of ["gone", "none", "invisible", "swapped"] as const)
      test(`${controlled ? "controlled" : "uncontrolled"}, trigger ${mode}: it closes, and is closed when the trigger is back`, async () => {
        render(<RawPopoverHarness controlled={controlled} />);
        fireEvent.click(screen.getByRole("button", { name: "bell" }));
        expect(screen.getByText("Inbox panel")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: `to-${mode}` }));
        await waitFor(() =>
          expect(screen.queryByText("Inbox panel")).toBeNull(),
        );
        if (controlled)
          expect(screen.getByTestId("open").textContent).toBe("false");
        fireEvent.click(screen.getByRole("button", { name: "to-shown" }));
        const back = screen.getByRole("button", { name: "bell" });
        expect(screen.queryByText("Inbox panel")).toBeNull();
        expect(back.getAttribute("aria-expanded")).toBe("false");
        fireEvent.click(back);
        expect(screen.getByText("Inbox panel")).toBeTruthy();
      });
});

describe("a popover built from RadixPopover's parts that is open from the first render", () => {
  test("stays open, controlled or not", () => {
    function Open({ controlled }: { controlled: boolean }) {
      const [open, setOpen] = useState(true);
      const rootProps = controlled
        ? { open, onOpenChange: setOpen }
        : { defaultOpen: true };
      return (
        <RadixPopover.Root {...rootProps}>
          <RadixPopover.Trigger asChild>
            <button type="button">bell</button>
          </RadixPopover.Trigger>
          <RadixPopover.Portal>
            <RadixPopover.Content>Inbox panel</RadixPopover.Content>
          </RadixPopover.Portal>
        </RadixPopover.Root>
      );
    }
    for (const controlled of [true, false]) {
      const { unmount } = render(<Open controlled={controlled} />);
      expect(screen.getByText("Inbox panel")).toBeTruthy();
      unmount();
    }
  });

  // NOTE: Radix names each part twice (`Popover`, `PopoverTrigger`...), and both names are watched.
  test("the parts under Radix's second names are watched too", async () => {
    function Aliased() {
      const [gone, setGone] = useState(false);
      return (
        <>
          <RadixPopover.Popover>
            {gone ? null : (
              <RadixPopover.PopoverTrigger asChild>
                <button type="button">bell</button>
              </RadixPopover.PopoverTrigger>
            )}
            <RadixPopover.Portal>
              <RadixPopover.PopoverContent>
                Inbox panel
              </RadixPopover.PopoverContent>
            </RadixPopover.Portal>
          </RadixPopover.Popover>
          <button type="button" onClick={() => setGone(true)}>
            remove
          </button>
        </>
      );
    }
    render(<Aliased />);
    fireEvent.click(screen.getByRole("button", { name: "bell" }));
    expect(screen.getByText("Inbox panel")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "remove" }));
    await waitFor(() => expect(screen.queryByText("Inbox panel")).toBeNull());
  });
});

// NOTE: closed the usual way, the box would play its exit animation against a trigger with no box,
// in the top left corner: it is hidden in the commit that takes the trigger out.
test("a RadixPopover box is hidden in the commit that takes its trigger out", async () => {
  const seen: string[] = [];
  function Spy({ shown }: { shown: boolean }) {
    useLayoutEffect(() => {
      if (shown) return;
      const box = document.querySelector<HTMLElement>("[data-raw-box]");
      seen.push(box ? box.style.display || "shown" : "gone");
    }, [shown]);
    return null;
  }
  function Harness() {
    const [shown, setShown] = useState(true);
    return (
      <>
        <RadixPopover.Root>
          {shown ? (
            <RadixPopover.Trigger asChild>
              <button type="button">bell</button>
            </RadixPopover.Trigger>
          ) : null}
          <RadixPopover.Portal>
            <RadixPopover.Content data-raw-box="">
              Inbox panel
            </RadixPopover.Content>
          </RadixPopover.Portal>
        </RadixPopover.Root>
        <Spy shown={shown} />
        <button type="button" onClick={() => setShown(false)}>
          toggle
        </button>
      </>
    );
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "bell" }));
  expect(screen.getByText("Inbox panel")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "toggle" }));
  expect(seen).toEqual(["none"]);
  await waitFor(() => expect(screen.queryByText("Inbox panel")).toBeNull());
});
